import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { UserRecord } from '../src/types';
import { nextEntityId, type IDataRepository } from './store';
import { isPersonalEmailDomain } from './validators';

interface FirebaseConfig {
  projectId: string;
}

function loadFirebaseProjectId(): string {
  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as FirebaseConfig;
    return parsed.projectId || '';
  } catch {
    return '';
  }
}

const PROJECT_ID = loadFirebaseProjectId();
const JWKS = PROJECT_ID
  ? createRemoteJWKSet(
      new URL(
        'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
      )
    )
  : null;

export const SESSION_COOKIE_NAME = 'dayflow_session';
export const SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180 days (persists until manual sign-out or cookie clear)

export interface AuthenticatedRequest extends Request {
  authMember?: UserRecord;
  authSessionTokenHash?: string;
  googleAccessToken?: string;
}

const recentSignInLog = new Map<string, number>();

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  try {
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derived = crypto.scryptSync(password, salt, 64);
    if (keyBuf.length !== derived.length) return false;
    return crypto.timingSafeEqual(keyBuf, derived);
  } catch {
    return false;
  }
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function setSessionCookie(res: Response, rawToken: string): void {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(
      rawToken
    )}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}

export function clearSessionCookie(res: Response): void {
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}

export async function verifyFirebaseIdToken(idToken: string): Promise<{
  email: string;
  name: string;
  picture?: string;
  emailVerified: boolean;
}> {
  if (!PROJECT_ID || !JWKS) {
    throw new Error('Firebase project is not configured');
  }
  const { payload } = await jwtVerify(idToken, JWKS, {
    issuer: `https://securetoken.google.com/${PROJECT_ID}`,
    audience: PROJECT_ID,
  });

  const email =
    typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
  const emailVerified = payload.email_verified === true;
  const name =
    typeof payload.name === 'string' && payload.name.trim()
      ? payload.name.trim()
      : email.split('@')[0] || 'Team Member';
  const picture =
    typeof payload.picture === 'string' ? payload.picture : undefined;

  if (!email) {
    throw new Error('Token missing email claim');
  }
  return { email, name, picture, emailVerified };
}

export async function resolveOrProvisionEmailUser(
  repository: IDataRepository,
  params: {
    email: string;
    name?: string;
    picture?: string;
    allowInitialSuperAdminBootstrap?: boolean;
  }
): Promise<{ errorStatus: number; errorMessage: string } | { user: UserRecord }> {
  const cleanEmail = params.email.trim().toLowerCase();
  const domain = cleanEmail.split('@')[1] || '';

  return repository.mutate((draft) => {
    const hasAnySuperAdmin = draft.users.some(
      (u) => u.role === 'SUPER_ADMIN' && u.status === 'Active'
    );
    let found = draft.users.find((u) => u.email.toLowerCase() === cleanEmail);
    const nowIso = new Date().toISOString();

    const hasValidPendingInvite = draft.projectInvitations.some(
      (inv) =>
        inv.inviteeEmail.toLowerCase() === cleanEmail &&
        inv.invitationStatus === 'Pending' &&
        inv.expiresAt > nowIso
    );

    if (!found) {
      if (!hasAnySuperAdmin && !params.allowInitialSuperAdminBootstrap) {
        return {
          errorStatus: 403,
          errorMessage:
            'Workspace setup is not complete yet. Complete initial Super Admin setup first.',
        };
      }

      if (hasAnySuperAdmin && !hasValidPendingInvite) {
        if (
          draft.systemSettings.blockPersonalDomains &&
          isPersonalEmailDomain(cleanEmail) &&
          !draft.systemSettings.allowedDomains.includes(domain)
        ) {
          return {
            errorStatus: 403,
            errorMessage:
              'Personal email accounts are not permitted unless explicitly invited or added by an administrator.',
          };
        }

        if (draft.systemSettings.allowedDomains.length === 0) {
          return {
            errorStatus: 403,
            errorMessage:
              'Your email is not registered in DayFlow yet. Ask your Super Admin or Project Admin to add your email address.',
          };
        }

        if (!draft.systemSettings.allowedDomains.includes(domain)) {
          return {
            errorStatus: 403,
            errorMessage: `Domain "${domain}" is not an approved workspace email domain.`,
          };
        }
      }

      const userId = nextEntityId(
        draft,
        'user',
        'USR',
        draft.users.map((u) => u.userId),
        3
      );
      found = {
        userId,
        email: cleanEmail,
        name:
          (params.name && params.name.trim()) ||
          cleanEmail.split('@')[0] ||
          'Team Member',
        avatarUrl: params.picture,
        role: hasAnySuperAdmin ? 'MEMBER' : 'SUPER_ADMIN',
        status: 'Active',
        createdAt: nowIso,
        updatedAt: nowIso,
        lastLoginAt: nowIso,
      };
      draft.users.push(found);

      draft.auditLogs.unshift({
        auditId: `AUD-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        actorId: found.userId,
        actorEmail: found.email,
        actorRole: found.role,
        action: hasAnySuperAdmin
          ? hasValidPendingInvite
            ? 'USER_PROVISIONED_FROM_INVITATION'
            : 'MEMBER_DOMAIN_PROVISIONED'
          : 'INITIAL_SUPER_ADMIN_PROVISIONED',
        entityType: 'User',
        entityId: found.userId,
        newValue: { email: found.email, role: found.role },
        timestamp: nowIso,
      });
    } else {
      if (found.status !== 'Active') {
        return {
          errorStatus: 403,
          errorMessage:
            'Your account has been deactivated. Contact a Super Admin.',
        };
      }
      if (
        draft.systemSettings.allowedDomains.length > 0 &&
        !draft.systemSettings.allowedDomains.includes(domain) &&
        found.role === 'MEMBER' &&
        !hasValidPendingInvite
      ) {
        return {
          errorStatus: 403,
          errorMessage: `Domain "${domain}" is not permitted.`,
        };
      }
      if (params.picture && found.avatarUrl !== params.picture) {
        found.avatarUrl = params.picture;
      }
      found.lastLoginAt = nowIso;
      found.updatedAt = nowIso;
    }

    const lastSignIn = recentSignInLog.get(found.email) || 0;
    if (Date.now() - lastSignIn > 30 * 60 * 1000) {
      recentSignInLog.set(found.email, Date.now());
      draft.auditLogs.unshift({
        auditId: `AUD-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        actorId: found.userId,
        actorEmail: found.email,
        actorRole: found.role,
        action: 'USER_SIGNIN',
        entityType: 'Auth',
        entityId: found.userId,
        newValue: { email: found.email, role: found.role },
        timestamp: nowIso,
      });
      if (draft.auditLogs.length > 5000) {
        draft.auditLogs.length = 5000;
      }
    }

    return { user: found };
  });
}

export function createRequireAuth(repository: IDataRepository) {
  return async function requireAuth(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const googleTokenHeader = req.headers['x-google-access-token'];
      if (typeof googleTokenHeader === 'string' && googleTokenHeader.trim()) {
        req.googleAccessToken = googleTokenHeader.trim();
      }

      // 1. Primary path: persistent HttpOnly cookie session (no Google auth required)
      const cookies = parseCookies(req.headers.cookie);
      const rawSessionToken = cookies[SESSION_COOKIE_NAME];

      if (rawSessionToken) {
        const tokenHash = hashSessionToken(rawSessionToken);
        const nowIso = new Date().toISOString();
        const store = await repository.read();
        const session = (store.sessions || []).find(
          (s) => s.tokenHash === tokenHash && s.expiresAt > nowIso
        );
        if (session) {
          const user = store.users.find(
            (u) => u.userId === session.userId && u.status === 'Active'
          );
          if (user) {
            // Sliding renewal when more than 24h elapsed since lastSeenAt
            const lastSeenMs = Date.parse(session.lastSeenAt || session.createdAt);
            if (!Number.isNaN(lastSeenMs) && Date.now() - lastSeenMs > 24 * 60 * 60 * 1000) {
              void repository.mutate((draft) => {
                const rec = (draft.sessions || []).find(
                  (s) => s.tokenHash === tokenHash
                );
                if (rec) {
                  rec.lastSeenAt = new Date().toISOString();
                  rec.expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
                }
              });
            }
            req.authMember = {
              ...user,
              hasPassword: Boolean(store.credentials?.[user.userId]),
            };
            req.authSessionTokenHash = tokenHash;
            next();
            return;
          }
        }
      }

      // 2. Secondary path: optional Firebase ID Token Bearer (e.g. if signed in with Google)
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const idToken = authHeader.slice('Bearer '.length).trim();
        if (idToken) {
          const verified = await verifyFirebaseIdToken(idToken);
          if (!verified.emailVerified) {
            res
              .status(403)
              .json({ error: 'Verified Google Workspace email is required.' });
            return;
          }
          const result = await resolveOrProvisionEmailUser(repository, {
            email: verified.email,
            name: verified.name,
            picture: verified.picture,
            allowInitialSuperAdminBootstrap: false,
          });
          if ('errorStatus' in result) {
            res.status(result.errorStatus).json({ error: result.errorMessage });
            return;
          }
          const store = await repository.read();
          req.authMember = {
            ...result.user,
            hasPassword: Boolean(store.credentials?.[result.user.userId]),
          };
          next();
          return;
        }
      }

      res.status(401).json({ error: 'Authentication required' });
    } catch (err) {
      console.error('Auth verification error:', err);
      res.status(401).json({ error: 'Invalid or expired authentication session' });
    }
  };
}

export function requireSuperAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
  if (!req.authMember) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  if (req.authMember.role !== 'SUPER_ADMIN') {
    res.status(403).json({ error: 'Super Admin privileges required' });
    return;
  }
  next();
}

export function requireAdminOrSuperAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
  if (!req.authMember) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  if (req.authMember.role !== 'SUPER_ADMIN' && req.authMember.role !== 'ADMIN') {
    res
      .status(403)
      .json({ error: 'Admin or Super Admin privileges required' });
    return;
  }
  next();
}
