import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import {
  getSprintEndBoundaryUtcIso,
  getSprintWorkingWeekKey,
  getWorkingWeekBounds,
  normalizeSprintName,
  normalizeSprintStatusValue,
  suggestSprintSchedule,
} from './shared/workCalendar';
import {
  clearSessionCookie,
  createRequireAuth,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  parseCookies,
  requireAdminOrSuperAdmin,
  requireSuperAdmin,
  resolveOrProvisionEmailUser,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  setSessionCookie,
  verifyPassword,
  type AuthenticatedRequest,
} from './server/auth';
import {
  assertNoRoleEscalation,
  canAccessProject,
  canCreateProject,
  canLogWorkForUser,
  canManageHoliday,
  canManageLeaveForUser,
  canManageProject,
  canModifyWorkEntry,
  getAccessibleProjectIds,
  getManageableProjectIds,
  getUserProjectIds,
} from './server/authz';
import {
  createDayFlowSpreadsheet,
  getSpreadsheetMetadata,
  syncStoreToGoogleSheet,
} from './server/googleWorkspace';
import {
  appendAudit,
  buildHolidayTemplateCsv,
  computeAccessibleProjects,
  computeSprintOverviews,
  computeTeamDailyOverview,
  generateWeeklyTeamUpdate,
  getDefaultReportColumns,
  getEffectiveProjectConfig,
  getEntryConfigForValidation,
  getOrBuildUserReportPreference,
  parseAndValidateHolidayImport,
  queryWorkReports,
  sanitizeHolidayListForViewer,
  sanitizeLeaveListForViewer,
  sanitizeUserForViewer,
  serializeReportRowsToCsv,
  ServiceError,
  snapshotGlobalConfigVersion,
  snapshotProjectConfigVersion,
  validateWorkDateAndSprintRules,
} from './server/services';
import {
  computeNextSprintNumberForProject,
  SprintSchedulerManager,
} from './server/sprintEngine';
import {
  createActiveRepository,
  nextEntityId,
  performHistoricalSprintMigration,
  type IDataRepository,
} from './server/store';
import {
  completeDaySchema,
  dateRegex,
  emailLoginSchema,
  fieldCreateSchema,
  fieldOptionCreateSchema,
  fieldOptionUpdateSchema,
  fieldUpdateSchema,
  getDateTimePartsInTimezone,
  holidayCreateSchema,
  holidayImportConfirmSchema,
  holidayImportPreviewSchema,
  holidayUpdateSchema,
  initialWorkspaceSetupSchema,
  leaveCreateSchema,
  leaveUpdateSchema,
  profilePasswordSchema,
  projectCreateSchema,
  projectInvitationCreateSchema,
  projectMembershipPatchSchema,
  projectUpdateSchema,
  reopenDaySchema,
  reportPreferenceSchema,
  settingsUpdateSchema,
  sprintCloneSchema,
  sprintCreateSchema,
  sprintPauseSchema,
  sprintUpdateSchema,
  userCreateSchema,
  userUpdateSchema,
  validateDynamicFieldValues,
  workEntryPatchSchema,
  workEntryPayloadSchema,
} from './server/validators';
import {
  classifyUserDayState,
  DEFAULT_SPRINT_CONFIG,
  getAllRelevantHolidaysForDate,
  getDateRangeList,
  sanitizeLeaveForViewer,
} from './shared/workCalendar';
import type {
  HolidayImportRecord,
  HolidayRecord,
  LeaveRecord,
  Project,
  ProjectConfigurationVersion,
  ProjectInvitation,
  ProjectMembership,
  SemanticWorkStatus,
  Sprint,
  SprintStatus,
  UserReportPreference,
  WorkFieldDefinition,
  WorkFieldOption,
} from './src/types';

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

const rateWindowMap = new Map<string, number[]>();
const RATE_CLEANUP_INTERVAL = setInterval(() => {
  const cutoff = Date.now() - 120_000;
  for (const [k, stamps] of rateWindowMap.entries()) {
    const fresh = stamps.filter((t) => t > cutoff);
    if (fresh.length === 0) {
      rateWindowMap.delete(k);
    } else {
      rateWindowMap.set(k, fresh);
    }
  }
}, 60_000);
RATE_CLEANUP_INTERVAL.unref();

function rateLimit(maxRequests: number, windowMs: number, scope = 'api') {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${scope}:${ip}:${req.method === 'GET' ? 'read' : 'write'}`;
    const now = Date.now();
    const timestamps = (rateWindowMap.get(key) || []).filter(
      (t) => now - t < windowMs
    );
    if (timestamps.length >= maxRequests) {
      res.status(429).json({ error: 'Too many requests. Please slow down.' });
      return;
    }
    timestamps.push(now);
    rateWindowMap.set(key, timestamps);
    next();
  };
}

function sameOriginAndCsrfGuard(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  const rawForwarded = req.headers['x-forwarded-host'];
  const forwardedHost = Array.isArray(rawForwarded)
    ? rawForwarded[0]
    : rawForwarded?.split(',')[0]?.trim();
  const host = forwardedHost || req.headers.host;

  if (origin) {
    try {
      const originHost = new URL(origin).host;
      if (host && originHost !== host) {
        res.status(403).json({ error: 'Cross-origin request rejected' });
        return;
      }
    } catch {
      res.status(403).json({ error: 'Invalid Origin header' });
      return;
    }
  }

  // Require explicit Origin or custom X-Requested-With header on cookie-authenticated mutations
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const cookies = parseCookies(req.headers.cookie);
    const hasSessionCookie = Boolean(cookies[SESSION_COOKIE_NAME]);
    const hasBearer = Boolean(req.headers.authorization?.startsWith('Bearer '));
    if (hasSessionCookie && !hasBearer) {
      const hasCustomHeader = req.headers['x-requested-with'] === 'DayFlow';
      if (!origin && !hasCustomHeader) {
        res.status(403).json({ error: 'Missing CSRF verification header' });
        return;
      }
    }
  }

  next();
}

export function createApiApp(repository: IDataRepository) {
  const app = express();
  const sprintScheduler = new SprintSchedulerManager(repository);
  app.locals.sprintScheduler = sprintScheduler;
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '4mb' }));

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use('/api', sameOriginAndCsrfGuard);
  app.use('/api', rateLimit(300, 60_000, 'global'));

  const requireAuth = createRequireAuth(repository);
  const authRateLimit = rateLimit(40, 60_000, 'auth');

  // Serialized idempotency cache checked/written inside repository.mutate()
  const idempotencyCache = new Map<
    string,
    { status: number; payload: unknown; createdAtMs: number }
  >();
  const IDEMPOTENCY_TTL_MS = 15 * 60_000;
  function getCachedIdempotentResult<T>(
    key: string | undefined
  ): { status: number; payload: T } | null {
    if (!key) return null;
    const hit = idempotencyCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.createdAtMs > IDEMPOTENCY_TTL_MS) {
      idempotencyCache.delete(key);
      return null;
    }
    return { status: hit.status, payload: hit.payload as T };
  }
  function setCachedIdempotentResult(
    key: string | undefined,
    status: number,
    payload: unknown
  ): void {
    if (!key) return;
    if (idempotencyCache.size >= 500) {
      const oldest = idempotencyCache.keys().next().value;
      if (oldest) idempotencyCache.delete(oldest);
    }
    idempotencyCache.set(key, { status, payload, createdAtMs: Date.now() });
  }

  function assertNoDuplicateSprintInProject(
    sprints: Sprint[],
    candidate: {
      projectId: string;
      name: string;
      startDate: string;
      endDate: string;
      excludeSprintId?: string;
    }
  ): void {
    const candWeekKey = getSprintWorkingWeekKey(
      candidate.projectId,
      candidate.startDate
    );
    const candNormName = normalizeSprintName(candidate.name);
    for (const s of sprints) {
      if (s.projectId !== candidate.projectId || s.status === 'Archived') continue;
      if (candidate.excludeSprintId && s.sprintId === candidate.excludeSprintId) {
        continue;
      }
      if (
        s.startDate === candidate.startDate &&
        s.endDate === candidate.endDate
      ) {
        throw new ServiceError(
          409,
          `A sprint ("${s.name}") for ${candidate.startDate} to ${candidate.endDate} already exists in this project.`,
          { code: 'DUPLICATE_SPRINT', details: { existingSprint: s } }
        );
      }
      if (getSprintWorkingWeekKey(s.projectId, s.startDate) === candWeekKey) {
        throw new ServiceError(
          409,
          `A sprint ("${s.name}") already exists for this Mon–Fri working week (${s.startDate} to ${s.endDate}).`,
          { code: 'DUPLICATE_SPRINT', details: { existingSprint: s } }
        );
      }
      if (s.startDate <= candidate.endDate && s.endDate >= candidate.startDate) {
        throw new ServiceError(
          409,
          `Sprint dates overlap existing sprint "${s.name}" (${s.startDate} to ${s.endDate}) in this project.`,
          { code: 'DUPLICATE_SPRINT', details: { existingSprint: s } }
        );
      }
      if (normalizeSprintName(s.name) === candNormName) {
        throw new ServiceError(
          409,
          `A sprint named "${s.name}" already exists in this project.`,
          { code: 'DUPLICATE_SPRINT', details: { existingSprint: s } }
        );
      }
    }
  }

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      storage: repository.backendName || 'unknown',
      timestamp: new Date().toISOString(),
    });
  });

  // =========================================================================
  // EMAIL-FIRST PERSISTENT SESSION AUTHENTICATION
  // =========================================================================
  app.get('/api/auth/status', async (_req, res, next) => {
    try {
      const store = await repository.read();
      const hasSuperAdmin = store.users.some(
        (u) => u.role === 'SUPER_ADMIN' && u.status === 'Active'
      );
      res.json({
        needsSetup: !hasSuperAdmin && store.users.length === 0,
        companyName: store.systemSettings.companyName || 'DayFlow',
        authMode: store.systemSettings.authMode || 'email_only',
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/setup', authRateLimit, async (req, res, next) => {
    try {
      const parsed = initialWorkspaceSetupSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(
          400,
          parsed.error.issues[0]?.message || 'Invalid setup input'
        );
      }
      const { name, email, password, companyName } = parsed.data;
      const rawToken = generateSessionToken();
      const tokenHash = hashSessionToken(rawToken);
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();

      const createdUser = await repository.mutate((draft) => {
        if (draft.users.length > 0) {
          throw new ServiceError(
            409,
            'Workspace is already initialized. Sign in with your registered email.'
          );
        }

        if (companyName && companyName.trim()) {
          draft.systemSettings.companyName = companyName.trim();
        }

        const userId = nextEntityId(draft, 'user', 'USR', [], 3);
        const user = {
          userId,
          email,
          name,
          role: 'SUPER_ADMIN' as const,
          status: 'Active' as const,
          lastLoginAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        draft.users.push(user);

        if (!draft.credentials) draft.credentials = {};
        draft.credentials[userId] = {
          userId,
          passwordHash: hashPassword(password),
          updatedAt: nowIso,
        };

        if (!draft.sessions) draft.sessions = [];
        draft.sessions.push({
          tokenHash,
          userId,
          email,
          createdAt: nowIso,
          lastSeenAt: nowIso,
          expiresAt,
        });

        appendAudit(draft, {
          actorId: userId,
          actorEmail: email,
          actorRole: 'SUPER_ADMIN',
          action: 'INITIAL_SUPER_ADMIN_PROVISIONED',
          entityType: 'User',
          entityId: userId,
          newValue: { email, role: 'SUPER_ADMIN' },
        });

        return { ...user, hasPassword: true };
      });

      setSessionCookie(res, rawToken);
      res.status(201).json({ status: 'authenticated', user: createdUser });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/login', authRateLimit, async (req, res, next) => {
    try {
      const parsed = emailLoginSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(
          400,
          parsed.error.issues[0]?.message || 'Enter a valid email address.'
        );
      }
      const { email, password } = parsed.data;

      const storeBefore = await repository.read();
      if (storeBefore.users.length === 0) {
        res.status(409).json({
          error: 'Workspace setup is required before signing in.',
          needsSetup: true,
        });
        return;
      }

      const resolved = await resolveOrProvisionEmailUser(repository, {
        email,
        allowInitialSuperAdminBootstrap: false,
      });

      if ('errorStatus' in resolved) {
        res.status(resolved.errorStatus).json({ error: resolved.errorMessage });
        return;
      }

      const user = resolved.user;
      const latestStore = await repository.read();
      const cred = latestStore.credentials?.[user.userId];
      const workspaceRequiresPassword =
        latestStore.systemSettings.authMode === 'password_required';
      const adminRequiresPassword =
        Boolean(latestStore.systemSettings.requireAdminPassword) &&
        (user.role === 'SUPER_ADMIN' || user.role === 'ADMIN');

      // If this user already has a password OR policy requires one, verify it
      if (cred) {
        if (!password) {
          res.json({
            status: 'password_required',
            email: user.email,
            name: user.name,
          });
          return;
        }
        if (!verifyPassword(password, cred.passwordHash)) {
          throw new ServiceError(401, 'Incorrect password for this account.');
        }
      } else if (workspaceRequiresPassword || adminRequiresPassword) {
        if (!password) {
          res.json({
            status: 'set_password_required',
            email: user.email,
            name: user.name,
          });
          return;
        }
        if (password.length < 6) {
          throw new ServiceError(
            400,
            'Password must be at least 6 characters.'
          );
        }
        const hashed = hashPassword(password);
        await repository.mutate((draft) => {
          if (!draft.credentials) draft.credentials = {};
          draft.credentials[user.userId] = {
            userId: user.userId,
            passwordHash: hashed,
            updatedAt: new Date().toISOString(),
          };
          appendAudit(draft, {
            actorId: user.userId,
            actorEmail: user.email,
            actorRole: user.role,
            action: 'USER_PASSWORD_CONFIGURED',
            entityType: 'Auth',
            entityId: user.userId,
          });
        });
      }

      const rawToken = generateSessionToken();
      const tokenHash = hashSessionToken(rawToken);
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();

      await repository.mutate((draft) => {
        if (!draft.sessions) draft.sessions = [];
        // Prune expired sessions and cap per-user sessions to 25
        draft.sessions = draft.sessions.filter((s) => s.expiresAt > nowIso);
        const userSessions = draft.sessions.filter(
          (s) => s.userId === user.userId
        );
        if (userSessions.length >= 25) {
          const oldest = userSessions
            .slice()
            .sort((a, b) => a.lastSeenAt.localeCompare(b.lastSeenAt))[0];
          if (oldest) {
            draft.sessions = draft.sessions.filter(
              (s) => s.tokenHash !== oldest.tokenHash
            );
          }
        }
        draft.sessions.push({
          tokenHash,
          userId: user.userId,
          email: user.email,
          createdAt: nowIso,
          lastSeenAt: nowIso,
          expiresAt,
        });
      });

      setSessionCookie(res, rawToken);
      res.json({
        status: 'authenticated',
        user: {
          ...user,
          hasPassword: Boolean(
            cred || workspaceRequiresPassword || adminRequiresPassword
          ),
        },
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/logout', async (req, res, next) => {
    try {
      const cookies = parseCookies(req.headers.cookie);
      const rawToken = cookies[SESSION_COOKIE_NAME];
      if (rawToken) {
        const tokenHash = hashSessionToken(rawToken);
        await repository.mutate((draft) => {
          if (draft.sessions) {
            draft.sessions = draft.sessions.filter(
              (s) => s.tokenHash !== tokenHash
            );
          }
        });
      }
      clearSessionCookie(res);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/revoke-other-sessions', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const keepHash = req.authSessionTokenHash;
      await repository.mutate((draft) => {
        if (draft.sessions) {
          draft.sessions = draft.sessions.filter(
            (s) => s.userId !== actor.userId || (keepHash && s.tokenHash === keepHash)
          );
        }
        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'OTHER_SESSIONS_REVOKED',
          entityType: 'Auth',
          entityId: actor.userId,
        });
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/profile/password', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const parsed = profilePasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(
          400,
          parsed.error.issues[0]?.message || 'Invalid password payload'
        );
      }
      const { currentPassword, newPassword } = parsed.data;
      await repository.mutate((draft) => {
        if (!draft.credentials) draft.credentials = {};
        const existingCred = draft.credentials[actor.userId];
        if (existingCred) {
          if (
            !currentPassword ||
            !verifyPassword(currentPassword, existingCred.passwordHash)
          ) {
            throw new ServiceError(400, 'Current password is incorrect.');
          }
        }
        draft.credentials[actor.userId] = {
          userId: actor.userId,
          passwordHash: hashPassword(newPassword),
          updatedAt: new Date().toISOString(),
        };
        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: existingCred ? 'USER_PASSWORD_UPDATED' : 'USER_PASSWORD_SET',
          entityType: 'Auth',
          entityId: actor.userId,
        });
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // BOOTSTRAP (Strictly Role & Project Isolated)
  app.get('/api/bootstrap', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const user = req.authMember!;
    const nowIso = new Date().toISOString();
    let store = await repository.read();
    const hasOverdueInvites = store.projectInvitations.some(
      (inv) => inv.invitationStatus === 'Pending' && inv.expiresAt <= nowIso
    );
    if (hasOverdueInvites) {
      store = await repository.mutate((draft) => {
        for (const inv of draft.projectInvitations) {
          if (inv.invitationStatus === 'Pending' && inv.expiresAt <= nowIso) {
            inv.invitationStatus = 'Expired';
          }
        }
        return structuredClone(draft);
      });
    }

    const { dateStr: todayInTz, timeStr: timeInTz } = getDateTimePartsInTimezone(
      new Date(),
      store.systemSettings.timezone
    );

    const isSuperAdmin = user.role === 'SUPER_ADMIN';
    const isAdmin = user.role === 'ADMIN';
    const accessibleProjectIds = getAccessibleProjectIds(store, user);
    const manageableProjectIds = getManageableProjectIds(store, user);

    const projects = computeAccessibleProjects(store, user);
    const sprints = computeSprintOverviews(store, accessibleProjectIds);
    const teamDailyOverview = computeTeamDailyOverview(store, user, todayInTz);

    const visibleMemberships = store.projectMemberships.filter((m) =>
      accessibleProjectIds.has(m.projectId)
    );

    const sharedUserIds = new Set<string>([user.userId]);
    for (const m of visibleMemberships) {
      sharedUserIds.add(m.userId);
    }

    const managedPeerUserIds = new Set<string>([user.userId]);
    for (const m of visibleMemberships) {
      if (manageableProjectIds.has(m.projectId)) {
        managedPeerUserIds.add(m.userId);
      }
    }

    const visibleUsers = isSuperAdmin
      ? store.users.map((u) => ({
          ...u,
          hasPassword: Boolean(store.credentials?.[u.userId]),
        }))
      : isAdmin
      ? store.users
          .filter(
            (u) =>
              u.role !== 'SUPER_ADMIN' &&
              (sharedUserIds.has(u.userId) || u.status === 'Active')
          )
          .map((u) => sanitizeUserForViewer(u, user, true))
      : store.users
          .filter((u) => u.status === 'Active' && sharedUserIds.has(u.userId))
          .map((u) => sanitizeUserForViewer(u, user, false));

    const visibleInvitations = store.projectInvitations.filter(
      (inv) =>
        inv.inviteeEmail.toLowerCase() === user.email.toLowerCase() ||
        manageableProjectIds.has(inv.projectId)
    );

    const visibleWorkEntries = isSuperAdmin
      ? store.workEntries
      : isAdmin
      ? store.workEntries.filter(
          (w) =>
            accessibleProjectIds.has(w.projectId) &&
            (manageableProjectIds.has(w.projectId) || w.userId === user.userId)
        )
      : store.workEntries.filter(
          (w) =>
            accessibleProjectIds.has(w.projectId) && w.userId === user.userId
        );

    const visibleSubmissions = isSuperAdmin
      ? store.dailySubmissions
      : isAdmin
      ? store.dailySubmissions.filter((s) => managedPeerUserIds.has(s.userId))
      : store.dailySubmissions.filter((s) => s.userId === user.userId);

    const projectConfigs: Record<
      string,
      {
        version: number;
        fields: WorkFieldDefinition[];
        options: WorkFieldOption[];
        isProjectOverride: boolean;
      }
    > = {};
    for (const pid of accessibleProjectIds) {
      projectConfigs[pid] = getEffectiveProjectConfig(store, pid);
    }

    const visibleProjectConfigVersions = store.projectConfigurationVersions.filter(
      (cv) => accessibleProjectIds.has(cv.projectId)
    );

    const exposedSystemSettings = isSuperAdmin
      ? store.systemSettings
      : {
          ...store.systemSettings,
          allowedDomains: [],
          linkedSpreadsheetId: undefined,
          linkedSpreadsheetUrl: undefined,
        };

    const visibleHolidays = sanitizeHolidayListForViewer(store, user);
    const visibleLeaves = sanitizeLeaveListForViewer(store, user);
    const reportPreference = getOrBuildUserReportPreference(store, user);
    const visibleHolidayImports = isSuperAdmin
      ? store.holidayImports.slice(0, 50)
      : isAdmin
      ? store.holidayImports.filter((hi) => hi.actorId === user.userId).slice(0, 20)
      : [];

    res.json({
      currentUser: user,
      todayInTz,
      timeInTz,
      systemSettings: exposedSystemSettings,
      users: visibleUsers,
      projects,
      projectMemberships: visibleMemberships,
      projectInvitations: visibleInvitations,
      projectConfigs,
      projectConfigurationVersions: visibleProjectConfigVersions,
      sprints,
      holidays: visibleHolidays,
      holidayImports: visibleHolidayImports,
      leaves: visibleLeaves,
      reportPreference,
      schedulerRuns: isSuperAdmin
        ? store.schedulerRuns.slice(0, 25)
        : store.schedulerRuns.slice(0, 5),
      sprintMigrations: isSuperAdmin ? store.sprintMigrations.slice(0, 10) : [],
      teamDailyOverview,
      workEntries: visibleWorkEntries,
      dailySubmissions: visibleSubmissions,
      workFieldDefinitions: store.workFieldDefinitions
        .slice()
        .sort((a, b) => a.displayOrder - b.displayOrder),
      workFieldOptions: store.workFieldOptions
        .slice()
        .sort((a, b) => a.displayOrder - b.displayOrder),
      workFieldConfigurationVersions: store.workFieldConfigurationVersions,
      auditLogs: isSuperAdmin ? store.auditLogs.slice(0, 500) : [],
    });
  });

  // Paginated Work Entries & Audit Logs endpoints for scalable reads
  app.get('/api/work-entries', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const user = req.authMember!;
      const store = await repository.read();
      const accessible = getAccessibleProjectIds(store, user);
      const manageable = getManageableProjectIds(store, user);

      const projectId = typeof req.query.projectId === 'string' ? req.query.projectId.trim() : '';
      const userId = typeof req.query.userId === 'string' ? req.query.userId.trim() : '';
      const fromDate = typeof req.query.fromDate === 'string' ? req.query.fromDate.trim() : '';
      const toDate = typeof req.query.toDate === 'string' ? req.query.toDate.trim() : '';
      const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
      const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
      const offset = Math.max(Number(req.query.offset) || 0, 0);

      let items = store.workEntries.filter((w) => {
        if (user.role === 'SUPER_ADMIN') return true;
        if (!accessible.has(w.projectId)) return false;
        if (user.role === 'ADMIN') {
          return manageable.has(w.projectId) || w.userId === user.userId;
        }
        return w.userId === user.userId;
      });

      if (projectId) items = items.filter((w) => w.projectId === projectId);
      if (userId) items = items.filter((w) => w.userId === userId);
      if (fromDate) items = items.filter((w) => w.workDate >= fromDate);
      if (toDate) items = items.filter((w) => w.workDate <= toDate);
      if (q) {
        items = items.filter(
          (w) =>
            w.summary.toLowerCase().includes(q) ||
            w.category.toLowerCase().includes(q) ||
            (w.adoReference || '').toLowerCase().includes(q)
        );
      }

      res.json({
        total: items.length,
        limit,
        offset,
        items: items.slice(offset, offset + limit),
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/audit-logs', requireAuth, requireSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const store = await repository.read();
      const action = typeof req.query.action === 'string' ? req.query.action.trim() : '';
      const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
      const offset = Math.max(Number(req.query.offset) || 0, 0);
      const filtered = action
        ? store.auditLogs.filter((a) => a.action === action)
        : store.auditLogs;
      res.json({
        total: filtered.length,
        limit,
        offset,
        items: filtered.slice(offset, offset + limit),
      });
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // PROJECTS & ACCESS CONTROL
  // =========================================================================
  app.post('/api/projects', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      if (!canCreateProject(actor)) {
        throw new ServiceError(403, 'You are not authorized to create projects.');
      }
      const parsed = projectCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid project data');
      }
      const input = parsed.data;

      const created = await repository.mutate((draft) => {
        if (
          draft.projects.some(
            (p) => p.name.toLowerCase() === input.name.toLowerCase()
          )
        ) {
          throw new ServiceError(409, `A project named "${input.name}" already exists.`);
        }

        const nowIso = new Date().toISOString();
        const projectId = nextEntityId(
          draft,
          'project',
          'PRJ',
          draft.projects.map((p) => p.projectId),
          3
        );
        const project: Project = {
          projectId,
          name: input.name,
          description: input.description,
          ownerUserId: actor.userId,
          createdBy: actor.email,
          status: input.status,
          useProjectConfig: input.useProjectConfig,
          activeConfigVersion: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        draft.projects.unshift(project);

        // Creator automatically receives PROJECT_ADMIN membership
        const membership: ProjectMembership = {
          membershipId: nextEntityId(
            draft,
            'membership',
            'PMB',
            draft.projectMemberships.map((m) => m.membershipId)
          ),
          projectId,
          userId: actor.userId,
          projectRole: 'PROJECT_ADMIN',
          membershipStatus: 'Active',
          invitedBy: actor.email,
          joinedAt: nowIso,
          updatedAt: nowIso,
        };
        draft.projectMemberships.push(membership);

        // Snapshot initial project configuration from global defaults
        const cfg: ProjectConfigurationVersion = {
          configId: nextEntityId(
            draft,
            'proj_config',
            'PCFG',
            draft.projectConfigurationVersions.map((c) => c.configId)
          ),
          projectId,
          version: 1,
          configurationData: {
            fields: structuredClone(draft.workFieldDefinitions),
            options: structuredClone(draft.workFieldOptions),
          },
          createdBy: actor.email,
          createdAt: nowIso,
        };
        draft.projectConfigurationVersions.push(cfg);

        // Auto-generate initial current Mon-Fri & next Mon-Fri sprints when enabled
        const sConfig = {
          ...DEFAULT_SPRINT_CONFIG,
          ...(draft.systemSettings.sprintConfig || {}),
        };
        if (project.status === 'Active' && sConfig.autoGenerateEnabled) {
          // Ensure no duplicate and respect weekend rules on startup/reconcile
          const { dateStr: todayInTz } = getDateTimePartsInTimezone(
            new Date(),
            draft.systemSettings.timezone || 'Asia/Kolkata'
          );
          const curWeek = getWorkingWeekBounds(todayInTz);
          const wd = new Date(Date.UTC(
            Number(todayInTz.slice(0, 4)),
            Number(todayInTz.slice(5, 7)) - 1,
            Number(todayInTz.slice(8, 10))
          )).getUTCDay();
          if (wd >= 1 && wd <= 5) {
            const { sprintNumber, financialYear } = computeNextSprintNumberForProject(
              [],
              curWeek.startDate,
              sConfig
            );
            const sprId = nextEntityId(
              draft,
              'sprint',
              'SPR',
              draft.sprints.map((s) => s.sprintId)
            );
            draft.sprints.unshift({
              sprintId: sprId,
              projectId,
              name: `${sConfig.prefix} ${sprintNumber} (FY ${financialYear})`,
              objective: `Automated Monday–Friday working sprint (${curWeek.startDate} to ${curWeek.endDate}) for ${project.name}.`,
              startDate: curWeek.startDate,
              endDate: curWeek.endDate,
              status: 'Active',
              sprintNumber,
              financialYear,
              isAutoGenerated: true,
              configVersion: draft.systemSettings.calendarConfigVersion || 1,
              pauseHistory: [],
              modificationHistory: [],
              createdBy: 'SYSTEM',
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }
        }

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'PROJECT_CREATED',
          entityType: 'Project',
          entityId: projectId,
          projectId,
          newValue: project,
        });

        return project;
      });

      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/projects/:projectId', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const projectId = String(req.params.projectId);
      const parsed = projectUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid project update');
      }
      const patch = parsed.data;

      const updated = await repository.mutate((draft) => {
        const project = draft.projects.find((p) => p.projectId === projectId);
        if (!project) throw new ServiceError(404, 'Project not found.');
        if (!canManageProject(draft, actor, projectId)) {
          throw new ServiceError(403, 'You do not have Project Admin access for this project.');
        }

        // Archiving restriction: only Super Admin or Project Owner (with Project Admin access) can archive
        if (
          patch.status === 'Archived' &&
          actor.role !== 'SUPER_ADMIN' &&
          project.ownerUserId !== actor.userId
        ) {
          throw new ServiceError(
            403,
            'Only the Project Owner or a Super Admin can archive this project.'
          );
        }

        const prev = structuredClone(project);
        if (patch.name !== undefined) project.name = patch.name;
        if (patch.description !== undefined) project.description = patch.description;
        if (patch.status !== undefined) project.status = patch.status;
        if (patch.useProjectConfig !== undefined) {
          project.useProjectConfig = patch.useProjectConfig;
        }
        project.updatedAt = new Date().toISOString();

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'PROJECT_UPDATED',
          entityType: 'Project',
          entityId: projectId,
          projectId,
          previousValue: prev,
          newValue: structuredClone(project),
        });
        return project;
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/projects/:projectId/transfer-ownership', requireAuth, requireSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const superAdmin = req.authMember!;
      const projectId = String(req.params.projectId);
      const newOwnerUserId = String(req.body?.newOwnerUserId || '').trim();
      if (!newOwnerUserId) {
        throw new ServiceError(400, 'Target newOwnerUserId is required.');
      }

      const updated = await repository.mutate((draft) => {
        const project = draft.projects.find((p) => p.projectId === projectId);
        if (!project) throw new ServiceError(404, 'Project not found.');
        const targetUser = draft.users.find(
          (u) => u.userId === newOwnerUserId && u.status === 'Active'
        );
        if (!targetUser) {
          throw new ServiceError(404, 'Target owner account not found or inactive.');
        }
        if (targetUser.role === 'MEMBER') {
          throw new ServiceError(
            400,
            'Project ownership can only be transferred to an active Admin or Super Admin.'
          );
        }

        const prevOwner = project.ownerUserId;
        const nowIso = new Date().toISOString();
        project.ownerUserId = targetUser.userId;
        project.updatedAt = nowIso;

        // Ensure new owner holds active PROJECT_ADMIN membership
        const existingMem = draft.projectMemberships.find(
          (m) => m.projectId === projectId && m.userId === targetUser.userId
        );
        if (existingMem) {
          existingMem.projectRole = 'PROJECT_ADMIN';
          existingMem.membershipStatus = 'Active';
          existingMem.updatedAt = nowIso;
        } else {
          draft.projectMemberships.push({
            membershipId: nextEntityId(
              draft,
              'membership',
              'PMB',
              draft.projectMemberships.map((m) => m.membershipId)
            ),
            projectId,
            userId: targetUser.userId,
            projectRole: 'PROJECT_ADMIN',
            membershipStatus: 'Active',
            invitedBy: superAdmin.email,
            joinedAt: nowIso,
            updatedAt: nowIso,
          });
        }

        appendAudit(draft, {
          actorId: superAdmin.userId,
          actorEmail: superAdmin.email,
          actorRole: superAdmin.role,
          action: 'PROJECT_OWNERSHIP_TRANSFERRED',
          entityType: 'Project',
          entityId: projectId,
          projectId,
          previousValue: { ownerUserId: prevOwner },
          newValue: { ownerUserId: targetUser.userId, ownerEmail: targetUser.email },
        });
        return project;
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // PROJECT INVITATIONS
  app.post('/api/projects/:projectId/invitations', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const projectId = String(req.params.projectId);
      const parsed = projectInvitationCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid invitation');
      }
      const { email, projectRole, expiresInDays } = parsed.data;

      const created = await repository.mutate((draft) => {
        const project = draft.projects.find((p) => p.projectId === projectId);
        if (!project) throw new ServiceError(404, 'Project not found.');
        if (!canManageProject(draft, actor, projectId)) {
          throw new ServiceError(
            403,
            'You are not authorized to invite users to this project.'
          );
        }

        const nowIso = new Date().toISOString();
        const existingUser = draft.users.find(
          (u) => u.email.toLowerCase() === email
        );

        // Enforce role escalation rules on invitation creation
        if (projectRole === 'PROJECT_ADMIN') {
          if (existingUser) {
            const escErr = assertNoRoleEscalation(
              actor,
              existingUser.role,
              projectRole
            );
            if (escErr) throw new ServiceError(403, escErr);
          } else {
            throw new ServiceError(
              400,
              'Project Admin access can only be invited for an existing Admin or Super Admin account.'
            );
          }
        }

        // Prevent inviting an existing active member again
        if (existingUser) {
          const activeMem = draft.projectMemberships.find(
            (m) =>
              m.projectId === projectId &&
              m.userId === existingUser.userId &&
              m.membershipStatus === 'Active'
          );
          if (activeMem) {
            throw new ServiceError(
              409,
              `${email} already has active access to this project.`
            );
          }
        }

        // Prevent duplicate pending non-expired invitations
        const dupInvite = draft.projectInvitations.find(
          (inv) =>
            inv.projectId === projectId &&
            inv.inviteeEmail.toLowerCase() === email &&
            inv.invitationStatus === 'Pending' &&
            inv.expiresAt > nowIso
        );
        if (dupInvite) {
          throw new ServiceError(
            409,
            `A pending invitation already exists for ${email} on this project.`
          );
        }

        const expiresAt = new Date(
          Date.now() + expiresInDays * 24 * 60 * 60 * 1000
        ).toISOString();

        const invitation: ProjectInvitation = {
          invitationId: nextEntityId(
            draft,
            'invitation',
            'INV',
            draft.projectInvitations.map((i) => i.invitationId)
          ),
          projectId,
          inviteeEmail: email,
          assignedProjectRole: projectRole,
          invitedBy: actor.email,
          invitationStatus: 'Pending',
          expiresAt,
          createdAt: nowIso,
        };
        draft.projectInvitations.unshift(invitation);

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'PROJECT_INVITATION_CREATED',
          entityType: 'ProjectInvitation',
          entityId: invitation.invitationId,
          projectId,
          newValue: invitation,
        });

        return invitation;
      });

      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/invitations/:invitationId/accept', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const invitationId = String(req.params.invitationId);

      const result = await repository.mutate((draft) => {
        const inv = draft.projectInvitations.find(
          (i) => i.invitationId === invitationId
        );
        if (!inv) throw new ServiceError(404, 'Invitation not found.');

        if (inv.inviteeEmail.toLowerCase() !== actor.email.toLowerCase()) {
          throw new ServiceError(
            403,
            'This invitation is addressed to a different user email.'
          );
        }
        if (inv.invitationStatus === 'Revoked') {
          throw new ServiceError(410, 'This invitation has been revoked.');
        }
        if (inv.invitationStatus === 'Accepted') {
          throw new ServiceError(409, 'This invitation has already been accepted.');
        }

        const nowIso = new Date().toISOString();
        if (inv.invitationStatus === 'Expired' || inv.expiresAt <= nowIso) {
          inv.invitationStatus = 'Expired';
          throw new ServiceError(410, 'This invitation has expired.');
        }

        // Prevent privilege escalation if user's global role is MEMBER
        const finalRole =
          actor.role === 'MEMBER' ? 'PROJECT_MEMBER' : inv.assignedProjectRole;

        inv.invitationStatus = 'Accepted';
        inv.acceptedAt = nowIso;

        const existingMem = draft.projectMemberships.find(
          (m) => m.projectId === inv.projectId && m.userId === actor.userId
        );
        let membership: ProjectMembership;
        if (existingMem) {
          existingMem.projectRole = finalRole;
          existingMem.membershipStatus = 'Active';
          existingMem.updatedAt = nowIso;
          membership = existingMem;
        } else {
          membership = {
            membershipId: nextEntityId(
              draft,
              'membership',
              'PMB',
              draft.projectMemberships.map((m) => m.membershipId)
            ),
            projectId: inv.projectId,
            userId: actor.userId,
            projectRole: finalRole,
            membershipStatus: 'Active',
            invitedBy: inv.invitedBy,
            joinedAt: nowIso,
            updatedAt: nowIso,
          };
          draft.projectMemberships.push(membership);
        }

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'PROJECT_INVITATION_ACCEPTED',
          entityType: 'ProjectInvitation',
          entityId: inv.invitationId,
          projectId: inv.projectId,
          newValue: { membershipId: membership.membershipId, projectRole: finalRole },
        });

        return { invitation: inv, membership };
      });

      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/invitations/:invitationId/revoke', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const invitationId = String(req.params.invitationId);

      const updated = await repository.mutate((draft) => {
        const inv = draft.projectInvitations.find(
          (i) => i.invitationId === invitationId
        );
        if (!inv) throw new ServiceError(404, 'Invitation not found.');
        if (!canManageProject(draft, actor, inv.projectId)) {
          throw new ServiceError(403, 'Not authorized to revoke invitations for this project.');
        }
        if (inv.invitationStatus !== 'Pending') {
          throw new ServiceError(400, `Cannot revoke an invitation in status "${inv.invitationStatus}".`);
        }
        const nowIso = new Date().toISOString();
        inv.invitationStatus = 'Revoked';
        inv.revokedBy = actor.email;
        inv.revokedAt = nowIso;

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'PROJECT_INVITATION_REVOKED',
          entityType: 'ProjectInvitation',
          entityId: inv.invitationId,
          projectId: inv.projectId,
          newValue: { inviteeEmail: inv.inviteeEmail },
        });
        return inv;
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // PROJECT MEMBERSHIPS MANAGEMENT
  app.patch('/api/projects/:projectId/memberships/:membershipId', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const projectId = String(req.params.projectId);
      const membershipId = String(req.params.membershipId);
      const parsed = projectMembershipPatchSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid membership update');
      }
      const patch = parsed.data;

      const updated = await repository.mutate((draft) => {
        const project = draft.projects.find((p) => p.projectId === projectId);
        if (!project) throw new ServiceError(404, 'Project not found.');
        if (!canManageProject(draft, actor, projectId)) {
          throw new ServiceError(403, 'Not authorized to manage project memberships.');
        }

        const membership = draft.projectMemberships.find(
          (m) => m.membershipId === membershipId && m.projectId === projectId
        );
        if (!membership) throw new ServiceError(404, 'Membership record not found.');

        const targetUser = draft.users.find((u) => u.userId === membership.userId);
        if (!targetUser) throw new ServiceError(404, 'User not found.');

        if (targetUser.role === 'SUPER_ADMIN' && actor.role !== 'SUPER_ADMIN') {
          throw new ServiceError(403, 'Admins cannot modify Super Admin memberships.');
        }

        if (
          project.ownerUserId === membership.userId &&
          actor.role !== 'SUPER_ADMIN' &&
          (patch.membershipStatus === 'Inactive' || patch.projectRole === 'PROJECT_MEMBER')
        ) {
          throw new ServiceError(
            403,
            'Cannot demote or deactivate the Project Owner. Ask a Super Admin to transfer ownership first.'
          );
        }

        if (patch.projectRole) {
          const escErr = assertNoRoleEscalation(
            actor,
            targetUser.role,
            patch.projectRole
          );
          if (escErr) throw new ServiceError(403, escErr);
        }

        const prev = structuredClone(membership);
        if (patch.projectRole !== undefined) membership.projectRole = patch.projectRole;
        if (patch.membershipStatus !== undefined) {
          membership.membershipStatus = patch.membershipStatus;
        }
        membership.updatedAt = new Date().toISOString();

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'PROJECT_MEMBERSHIP_UPDATED',
          entityType: 'ProjectMembership',
          entityId: membershipId,
          projectId,
          previousValue: prev,
          newValue: structuredClone(membership),
        });
        return membership;
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/projects/:projectId/memberships/:membershipId', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const projectId = String(req.params.projectId);
      const membershipId = String(req.params.membershipId);

      await repository.mutate((draft) => {
        const project = draft.projects.find((p) => p.projectId === projectId);
        if (!project) throw new ServiceError(404, 'Project not found.');
        if (!canManageProject(draft, actor, projectId)) {
          throw new ServiceError(403, 'Not authorized to remove members from this project.');
        }

        const idx = draft.projectMemberships.findIndex(
          (m) => m.membershipId === membershipId && m.projectId === projectId
        );
        if (idx === -1) throw new ServiceError(404, 'Membership record not found.');
        const membership = draft.projectMemberships[idx];

        const targetUser = draft.users.find((u) => u.userId === membership.userId);
        if (targetUser?.role === 'SUPER_ADMIN' && actor.role !== 'SUPER_ADMIN') {
          throw new ServiceError(403, 'Admins cannot remove Super Admin accounts.');
        }
        if (project.ownerUserId === membership.userId && actor.role !== 'SUPER_ADMIN') {
          throw new ServiceError(403, 'Cannot remove Project Owner from project.');
        }

        // Remove membership while strictly preserving historical workEntries
        const removed = draft.projectMemberships.splice(idx, 1)[0];
        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'PROJECT_MEMBERSHIP_REMOVED',
          entityType: 'ProjectMembership',
          entityId: membershipId,
          projectId,
          previousValue: removed,
        });
      });

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // PROJECT-AWARE FLEXIBLE WORK ENTRIES (With Admin Attribution & Backdate Rules)
  // =========================================================================
  app.post('/api/work-entries', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const parsed = workEntryPayloadSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid work entry payload');
      }
      const {
        projectId,
        workDate,
        fieldValues,
        relatedWorkId,
        targetUserId,
        historicalCorrectionReason,
        holidayExceptionReason,
        idempotencyKey,
      } = parsed.data;
      const scopedIdemKey = idempotencyKey
        ? `${actor.userId}::work_create::${idempotencyKey}`
        : undefined;

      const created = await repository.mutate((draft) => {
        const cached = getCachedIdempotentResult(scopedIdemKey);
        if (cached) {
          return cached.payload;
        }

        const project = draft.projects.find((p) => p.projectId === projectId);
        if (!project) throw new ServiceError(404, 'Selected project does not exist.');
        if (project.status !== 'Active') {
          throw new ServiceError(
            403,
            `Project "${project.name}" is ${project.status} and cannot accept new work entries.`
          );
        }

        const workOwnerId = targetUserId ? targetUserId.trim() : actor.userId;
        if (!canLogWorkForUser(draft, actor, workOwnerId, projectId)) {
          throw new ServiceError(
            403,
            workOwnerId !== actor.userId
              ? 'You are not authorized to attribute work entries to that team member.'
              : 'You do not have membership access to log work for this project.'
          );
        }

        const { dateStr: todayInTz } = getDateTimePartsInTimezone(
          new Date(),
          draft.systemSettings.timezone
        );
        if (workDate > todayInTz) {
          throw new ServiceError(400, `Cannot log work for a future date (${workDate}).`);
        }

        const activeConfig = getEffectiveProjectConfig(draft, projectId);
        let validated;
        try {
          validated = validateDynamicFieldValues(
            draft,
            activeConfig.fields,
            activeConfig.options,
            fieldValues,
            projectId
          );
        } catch (err) {
          throw new ServiceError(400, err instanceof Error ? err.message : 'Validation failed');
        }

        const {
          resolvedSprintId,
          requiresHistoricalAudit,
          isHolidayException,
          holidayNames,
          resolvedHolidayExceptionReason,
        } = validateWorkDateAndSprintRules({
          draft,
          actor,
          projectId,
          workDate,
          sprintId: validated.sprintId,
          historicalCorrectionReason,
          holidayExceptionReason,
        });

        const nowIso = new Date().toISOString();
        const workId = nextEntityId(
          draft,
          'work_entry',
          'WRK',
          draft.workEntries.map((w) => w.workId)
        );
        const isAdminAttributed = workOwnerId !== actor.userId;
        const entry = {
          workId,
          projectId,
          userId: workOwnerId,
          workDate,
          configVersion: activeConfig.version,
          configScope: activeConfig.isProjectOverride
            ? ('project' as const)
            : ('global' as const),
          fieldValues: validated.cleaned,
          summary: validated.summary,
          category: validated.category,
          status: validated.status,
          semanticStatus: validated.semanticStatus,
          sprintId: resolvedSprintId,
          adoReference: validated.adoReference,
          relatedWorkId: relatedWorkId || undefined,
          createdBy: actor.email,
          createdByUserId: actor.userId,
          createdByRole: actor.role,
          isAdminAttributed,
          historicalCorrectionReason: historicalCorrectionReason || undefined,
          isHolidayException: isHolidayException || undefined,
          holidayExceptionReason: resolvedHolidayExceptionReason,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        draft.workEntries.unshift(entry);
        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: isHolidayException
            ? 'HOLIDAY_WORK_EXCEPTION_LOGGED'
            : isAdminAttributed
            ? 'ADMIN_WORK_ENTRY_CREATED'
            : requiresHistoricalAudit
            ? 'HISTORICAL_WORK_ENTRY_CREATED'
            : 'WORK_ENTRY_CREATED',
          entityType: 'WorkEntry',
          entityId: entry.workId,
          projectId,
          newValue: isHolidayException
            ? { ...entry, holidayNames }
            : entry,
        });

        setCachedIdempotentResult(scopedIdemKey, 201, entry);
        return entry;
      });

      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/work-entries/:workId', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const workId = String(req.params.workId);
      const parsed = workEntryPatchSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid update payload');
      }

      const updated = await repository.mutate((draft) => {
        const entry = draft.workEntries.find((w) => w.workId === workId);
        if (!entry) throw new ServiceError(404, 'Work entry not found.');

        if (!canModifyWorkEntry(draft, actor, entry)) {
          throw new ServiceError(403, 'You are not authorized to edit this work entry.');
        }

        const nextWorkDate = parsed.data.workDate ?? entry.workDate;
        const { dateStr: todayInTz } = getDateTimePartsInTimezone(
          new Date(),
          draft.systemSettings.timezone
        );
        if (nextWorkDate > todayInTz) {
          throw new ServiceError(400, `Cannot log work for a future date (${nextWorkDate}).`);
        }

        const cfg = getEntryConfigForValidation(
          draft,
          entry.projectId,
          entry.configVersion,
          entry.configScope,
          entry.fieldValues
        );

        let validated;
        try {
          validated = validateDynamicFieldValues(
            draft,
            cfg.fields,
            cfg.options,
            parsed.data.fieldValues,
            entry.projectId
          );
        } catch (err) {
          throw new ServiceError(400, err instanceof Error ? err.message : 'Validation failed');
        }

        const {
          resolvedSprintId,
          requiresHistoricalAudit,
          isHolidayException,
          holidayNames,
          resolvedHolidayExceptionReason,
        } = validateWorkDateAndSprintRules({
          draft,
          actor,
          projectId: entry.projectId,
          workDate: nextWorkDate,
          sprintId: validated.sprintId ?? entry.sprintId,
          historicalCorrectionReason: parsed.data.historicalCorrectionReason,
          holidayExceptionReason: parsed.data.holidayExceptionReason,
          existingHolidayExceptionReason: entry.isHolidayException
            ? entry.holidayExceptionReason
            : undefined,
        });

        const previous = structuredClone(entry);
        entry.workDate = nextWorkDate;
        entry.fieldValues = validated.cleaned;
        entry.summary = validated.summary;
        entry.category = validated.category;
        entry.status = validated.status;
        entry.semanticStatus = validated.semanticStatus;
        entry.sprintId = resolvedSprintId;
        entry.adoReference = validated.adoReference;
        if (parsed.data.relatedWorkId !== undefined) {
          entry.relatedWorkId = parsed.data.relatedWorkId || undefined;
        }
        if (parsed.data.historicalCorrectionReason) {
          entry.historicalCorrectionReason = parsed.data.historicalCorrectionReason;
        }
        if (isHolidayException) {
          entry.isHolidayException = true;
          entry.holidayExceptionReason = resolvedHolidayExceptionReason;
        } else {
          entry.isHolidayException = undefined;
          entry.holidayExceptionReason = undefined;
        }
        entry.updatedAt = new Date().toISOString();

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: isHolidayException
            ? 'HOLIDAY_WORK_EXCEPTION_LOGGED'
            : entry.userId !== actor.userId || requiresHistoricalAudit
            ? 'ADMIN_WORK_ENTRY_CORRECTED'
            : 'WORK_ENTRY_UPDATED',
          entityType: 'WorkEntry',
          entityId: entry.workId,
          projectId: entry.projectId,
          previousValue: previous,
          newValue: isHolidayException
            ? { ...structuredClone(entry), holidayNames }
            : structuredClone(entry),
        });

        return entry;
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/work-entries/:workId', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const workId = String(req.params.workId);
      await repository.mutate((draft) => {
        const idx = draft.workEntries.findIndex((w) => w.workId === workId);
        if (idx === -1) throw new ServiceError(404, 'Work entry not found.');
        const entry = draft.workEntries[idx];

        if (!canModifyWorkEntry(draft, actor, entry)) {
          throw new ServiceError(403, 'You are not authorized to delete this work entry.');
        }
        if (
          actor.role === 'MEMBER' &&
          !draft.systemSettings.allowMemberEntryDeletion
        ) {
          throw new ServiceError(403, 'Entry deletion is disabled by system policy.');
        }

        // Prevent non-Admin from deleting closed-sprint entries
        if (entry.sprintId && actor.role === 'MEMBER') {
          const sprint = draft.sprints.find((s) => s.sprintId === entry.sprintId);
          if (sprint && sprint.status === 'Closed') {
            throw new ServiceError(
              403,
              'Cannot delete work entries associated with a Closed sprint.'
            );
          }
        }

        const removed = draft.workEntries.splice(idx, 1)[0];
        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'WORK_ENTRY_DELETED',
          entityType: 'WorkEntry',
          entityId: workId,
          projectId: entry.projectId,
          previousValue: removed,
        });
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // DAILY SUBMISSIONS
  // =========================================================================
  app.post('/api/submissions/complete-day', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const parsed = completeDaySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid submission request');
      }
      const { workDate, noWorkReason } = parsed.data;

      const submission = await repository.mutate((draft) => {
        const { dateStr: todayInTz } = getDateTimePartsInTimezone(
          new Date(),
          draft.systemSettings.timezone
        );
        if (workDate > todayInTz) {
          throw new ServiceError(400, 'Cannot complete daily submission for a future date.');
        }

        const existing = draft.dailySubmissions.find(
          (s) => s.userId === actor.userId && s.workDate === workDate
        );
        if (existing && existing.status === 'Submitted') {
          throw new ServiceError(409, 'Daily report for this date is already submitted.');
        }

        const entries = draft.workEntries.filter(
          (w) => w.userId === actor.userId && w.workDate === workDate
        );

        const minReason = draft.systemSettings.minNoWorkReasonLength || 10;
        if (entries.length === 0 && noWorkReason.trim().length < minReason) {
          throw new ServiceError(
            400,
            `At least one work entry is required, or provide a valid no-work reason (minimum ${minReason} characters).`
          );
        }

        for (const entry of entries) {
          const cfg = getEntryConfigForValidation(
            draft,
            entry.projectId,
            entry.configVersion,
            entry.configScope,
            entry.fieldValues
          );
          try {
            validateDynamicFieldValues(
              draft,
              cfg.fields,
              cfg.options,
              entry.fieldValues,
              entry.projectId
            );
          } catch (err) {
            throw new ServiceError(
              400,
              `Entry "${entry.summary}" (${entry.workId}) failed validation: ${
                err instanceof Error ? err.message : 'Invalid field'
              }`
            );
          }
        }

        const nowIso = new Date().toISOString();
        let record = existing;
        if (record) {
          record.entryCount = entries.length;
          record.status = 'Submitted';
          record.noWorkReason = entries.length === 0 ? noWorkReason : undefined;
          record.submittedBy = actor.email;
          record.submittedAt = nowIso;
          record.correctionHistory.push({
            correctedAt: nowIso,
            actorId: actor.userId,
            actorEmail: actor.email,
            action: 'Resubmit',
            reason: 'Resubmitted after Admin reopen',
          });
        } else {
          record = {
            submissionId: nextEntityId(
              draft,
              'submission',
              'SUB',
              draft.dailySubmissions.map((s) => s.submissionId)
            ),
            userId: actor.userId,
            workDate,
            entryCount: entries.length,
            status: 'Submitted',
            noWorkReason: entries.length === 0 ? noWorkReason : undefined,
            submittedBy: actor.email,
            submittedAt: nowIso,
            correctionHistory: [],
          };
          draft.dailySubmissions.unshift(record);
        }

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'DAILY_SUBMISSION_COMPLETED',
          entityType: 'DailySubmission',
          entityId: record.submissionId,
          newValue: {
            workDate,
            entryCount: record.entryCount,
            noWorkReason: record.noWorkReason,
          },
        });

        return record;
      });

      res.status(201).json(submission);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/submissions/reopen', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const parsed = reopenDaySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid reopen request');
      }
      const { userId, workDate, reason } = parsed.data;

      const updated = await repository.mutate((draft) => {
        const sub = draft.dailySubmissions.find(
          (s) => s.userId === userId && s.workDate === workDate
        );
        if (!sub) throw new ServiceError(404, 'Daily submission record not found.');
        if (sub.status === 'Reopened') {
          throw new ServiceError(400, 'This daily submission is already reopened.');
        }

        // Admin (non-SuperAdmin) can only reopen if they administer at least one project the member logged/belongs to
        if (admin.role !== 'SUPER_ADMIN') {
          const manageable = getManageableProjectIds(draft, admin);
          const dayEntries = draft.workEntries.filter(
            (w) => w.userId === userId && w.workDate === workDate
          );
          const sharesManaged =
            dayEntries.some((w) => manageable.has(w.projectId)) ||
            draft.projectMemberships.some(
              (m) =>
                m.userId === userId &&
                m.membershipStatus === 'Active' &&
                manageable.has(m.projectId)
            );
          if (!sharesManaged) {
            throw new ServiceError(
              403,
              'You can only reopen submissions for members within projects you administer.'
            );
          }
        }

        const prev = structuredClone(sub);
        const nowIso = new Date().toISOString();
        sub.status = 'Reopened';
        sub.reopenedBy = admin.email;
        sub.reopenedAt = nowIso;
        sub.reopenReason = reason;
        sub.correctionHistory.push({
          correctedAt: nowIso,
          actorId: admin.userId,
          actorEmail: admin.email,
          action: 'Reopen',
          reason,
        });

        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action: 'DAILY_SUBMISSION_REOPENED',
          entityType: 'DailySubmission',
          entityId: sub.submissionId,
          previousValue: prev,
          newValue: { status: sub.status, reopenReason: reason },
        });

        return sub;
      });

      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // PROJECT-SCOPED SPRINTS, PAUSE/RESUME, SCHEDULER & MIGRATION
  // =========================================================================
  app.post('/api/sprints', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const parsed = sprintCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid sprint data');
      }
      const input = parsed.data;
      if (input.endDate < input.startDate) {
        throw new ServiceError(400, 'Sprint end date cannot precede start date.');
      }
      const scopedIdemKey = input.idempotencyKey
        ? `${admin.userId}::sprint_create::${input.idempotencyKey}`
        : undefined;

      const created = await repository.mutate((draft) => {
        const cached = getCachedIdempotentResult(scopedIdemKey);
        if (cached) {
          return cached.payload;
        }

        if (!canManageProject(draft, admin, input.projectId)) {
          throw new ServiceError(
            403,
            'You do not have Project Admin permission to create sprints for this project.'
          );
        }

        assertNoDuplicateSprintInProject(draft.sprints, {
          projectId: input.projectId,
          name: input.name,
          startDate: input.startDate,
          endDate: input.endDate,
        });

        const nowIso = new Date().toISOString();
        const sprintId = nextEntityId(
          draft,
          'sprint',
          'SPR',
          draft.sprints.map((s) => s.sprintId),
          3
        );
        const sConfig = {
          ...DEFAULT_SPRINT_CONFIG,
          ...(draft.systemSettings.sprintConfig || {}),
        };
        const projectSprints = draft.sprints.filter(
          (s) => s.projectId === input.projectId
        );
        const nextNumInfo = computeNextSprintNumberForProject(
          projectSprints,
          input.startDate,
          sConfig
        );

        const sprint: Sprint = {
          sprintId,
          projectId: input.projectId,
          name: input.name,
          objective:
            input.objective.trim() ||
            `Weekly delivery and milestone execution (${input.startDate} to ${input.endDate}).`,
          startDate: input.startDate,
          endDate: input.endDate,
          status: normalizeSprintStatusValue(input.status) as SprintStatus,
          sprintNumber: input.sprintNumber ?? nextNumInfo.sprintNumber,
          financialYear: input.financialYear ?? nextNumInfo.financialYear,
          isAutoGenerated: false,
          configVersion: draft.systemSettings.calendarConfigVersion || 1,
          pauseHistory: [],
          modificationHistory: [],
          createdBy: admin.email,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        draft.sprints.unshift(sprint);
        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action: 'SPRINT_CREATED',
          entityType: 'Sprint',
          entityId: sprintId,
          projectId: input.projectId,
          newValue: sprint,
        });
        setCachedIdempotentResult(scopedIdemKey, 201, sprint);
        return sprint;
      });
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/sprints/:sprintId/clone', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const sourceSprintId = String(req.params.sprintId);
      const parsed = sprintCloneSchema.safeParse(req.body || {});
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid sprint clone payload');
      }
      const input = parsed.data;
      const scopedIdemKey = input.idempotencyKey
        ? `${admin.userId}::sprint_clone::${sourceSprintId}::${input.idempotencyKey}`
        : undefined;

      const cloned = await repository.mutate((draft) => {
        const cached = getCachedIdempotentResult(scopedIdemKey);
        if (cached) {
          return cached.payload;
        }

        const sourceSprint = draft.sprints.find((s) => s.sprintId === sourceSprintId);
        if (!sourceSprint) {
          throw new ServiceError(404, 'Source sprint not found.');
        }
        if (!canManageProject(draft, admin, sourceSprint.projectId)) {
          throw new ServiceError(
            403,
            'You do not have Project Admin permission to clone sprints for this project.'
          );
        }

        const timezone = draft.systemSettings.timezone || 'Asia/Kolkata';
        const todayInTz = getDateTimePartsInTimezone(new Date(), timezone).dateStr;
        const sConfig = {
          ...DEFAULT_SPRINT_CONFIG,
          ...(draft.systemSettings.sprintConfig || {}),
        };

        const suggested = suggestSprintSchedule({
          sprints: draft.sprints,
          projectId: sourceSprint.projectId,
          todayStr: todayInTz,
          config: sConfig,
          sourceSprint,
        });

        const startDate = input.startDate || suggested.startDate;
        const endDate = input.endDate || suggested.endDate;
        if (endDate < startDate) {
          throw new ServiceError(400, 'Sprint end date cannot precede start date.');
        }

        const nextNumInfo = computeNextSprintNumberForProject(
          draft.sprints.filter((s) => s.projectId === sourceSprint.projectId),
          startDate,
          sConfig
        );

        const name = (input.name || suggested.name).trim();
        const objective =
          input.objective !== undefined
            ? input.objective.trim() ||
              `Weekly delivery and milestone execution (${startDate} to ${endDate}).`
            : sourceSprint.objective;

        assertNoDuplicateSprintInProject(draft.sprints, {
          projectId: sourceSprint.projectId,
          name,
          startDate,
          endDate,
        });

        const nowIso = new Date().toISOString();
        const newSprintId = nextEntityId(
          draft,
          'sprint',
          'SPR',
          draft.sprints.map((s) => s.sprintId),
          3
        );

        const safeInitialStatus: 'Scheduled' | 'Active' =
          input.status === 'Active' || input.status === 'Scheduled'
            ? input.status
            : suggested.status;

        const newSprint: Sprint = {
          sprintId: newSprintId,
          projectId: sourceSprint.projectId,
          name,
          objective,
          startDate,
          endDate,
          status: safeInitialStatus,
          sprintNumber: input.sprintNumber ?? nextNumInfo.sprintNumber,
          financialYear: input.financialYear ?? nextNumInfo.financialYear,
          isAutoGenerated: false,
          configVersion: draft.systemSettings.calendarConfigVersion || 1,
          pauseHistory: [],
          modificationHistory: [],
          createdBy: admin.email,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        draft.sprints.unshift(newSprint);
        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action: 'SPRINT_CLONED',
          entityType: 'Sprint',
          entityId: newSprintId,
          projectId: sourceSprint.projectId,
          newValue: {
            ...newSprint,
            clonedFromSprintId: sourceSprint.sprintId,
            clonedFromSprintName: sourceSprint.name,
          },
        });

        setCachedIdempotentResult(scopedIdemKey, 201, newSprint);
        return newSprint;
      });

      res.status(201).json(cloned);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/sprints/:sprintId', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const sprintId = String(req.params.sprintId);
      const parsed = sprintUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid sprint update');
      }
      const patch = parsed.data;

      const updated = await repository.mutate((draft) => {
        const sprint = draft.sprints.find((s) => s.sprintId === sprintId);
        if (!sprint) throw new ServiceError(404, 'Sprint not found.');
        if (!canManageProject(draft, admin, sprint.projectId)) {
          throw new ServiceError(
            403,
            'You do not have Project Admin permission to update this sprint.'
          );
        }

        const nextName = patch.name ?? sprint.name;
        const nextStart = patch.startDate ?? sprint.startDate;
        const nextEnd = patch.endDate ?? sprint.endDate;
        if (nextEnd < nextStart) {
          throw new ServiceError(400, 'Sprint end date cannot precede start date.');
        }

        if (
          patch.name !== undefined ||
          patch.startDate !== undefined ||
          patch.endDate !== undefined
        ) {
          assertNoDuplicateSprintInProject(draft.sprints, {
            projectId: sprint.projectId,
            name: nextName,
            startDate: nextStart,
            endDate: nextEnd,
            excludeSprintId: sprintId,
          });
        }

        const prev = structuredClone(sprint);
        const changes: Record<string, { from: unknown; to: unknown }> = {};
        if (patch.name !== undefined && patch.name !== sprint.name) {
          changes.name = { from: sprint.name, to: patch.name };
          sprint.name = patch.name;
        }
        if (patch.objective !== undefined && patch.objective !== sprint.objective) {
          changes.objective = { from: sprint.objective, to: patch.objective };
          sprint.objective = patch.objective;
        }
        if (patch.startDate !== undefined && patch.startDate !== sprint.startDate) {
          changes.startDate = { from: sprint.startDate, to: patch.startDate };
          sprint.startDate = patch.startDate;
        }
        if (patch.endDate !== undefined && patch.endDate !== sprint.endDate) {
          changes.endDate = { from: sprint.endDate, to: patch.endDate };
          sprint.endDate = patch.endDate;
        }
        if (patch.sprintNumber !== undefined && patch.sprintNumber !== sprint.sprintNumber) {
          changes.sprintNumber = { from: sprint.sprintNumber, to: patch.sprintNumber };
          sprint.sprintNumber = patch.sprintNumber;
        }
        if (patch.financialYear !== undefined && patch.financialYear !== sprint.financialYear) {
          changes.financialYear = { from: sprint.financialYear, to: patch.financialYear };
          sprint.financialYear = patch.financialYear;
        }
        if (patch.status) {
          const normStatus = normalizeSprintStatusValue(patch.status);
          if (normStatus !== sprint.status) {
            changes.status = { from: sprint.status, to: normStatus };
            sprint.status = normStatus;
            if (normStatus === 'Closed' && !sprint.closedAt) {
              sprint.closedAt = getSprintEndBoundaryUtcIso(
                sprint.endDate,
                draft.systemSettings.timezone || 'Asia/Kolkata'
              );
            }
          }
        }
        const nowIso = new Date().toISOString();
        sprint.updatedAt = nowIso;
        if (!sprint.modificationHistory) sprint.modificationHistory = [];
        if (Object.keys(changes).length > 0) {
          sprint.modificationHistory.push({
            modifiedAt: nowIso,
            actorId: admin.userId,
            actorEmail: admin.email,
            changes,
            reason: patch.reason,
          });
        }

        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action:
            changes.name && Object.keys(changes).length === 1
              ? 'SPRINT_RENAMED'
              : 'SPRINT_UPDATED',
          entityType: 'Sprint',
          entityId: sprintId,
          projectId: sprint.projectId,
          previousValue: prev,
          newValue: structuredClone(sprint),
        });
        return sprint;
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/sprints/:sprintId/pause', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const sprintId = String(req.params.sprintId);
      const parsed = sprintPauseSchema.safeParse(req.body || {});
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid pause request');
      }

      const updated = await repository.mutate((draft) => {
        const sprint = draft.sprints.find((s) => s.sprintId === sprintId);
        if (!sprint) throw new ServiceError(404, 'Sprint not found.');
        if (!canManageProject(draft, admin, sprint.projectId)) {
          throw new ServiceError(403, 'Not authorized to pause sprints in this project.');
        }
        if (sprint.status === 'Closed' || sprint.status === 'Archived') {
          throw new ServiceError(
            400,
            `Cannot pause a sprint that is already ${sprint.status}.`
          );
        }
        if (sprint.status === 'Paused') {
          throw new ServiceError(409, 'Sprint is already Paused.');
        }

        const prevStatus = sprint.status;
        const nowIso = new Date().toISOString();
        sprint.status = 'Paused';
        sprint.pausedAt = nowIso;
        sprint.pausedBy = admin.email;
        sprint.pauseReason = parsed.data.reason || 'Paused by Project Admin';
        sprint.updatedAt = nowIso;
        if (!sprint.pauseHistory) sprint.pauseHistory = [];
        sprint.pauseHistory.push({
          action: 'Paused',
          actorId: admin.userId,
          actorEmail: admin.email,
          reason: sprint.pauseReason,
          timestamp: nowIso,
        });

        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action: 'SPRINT_PAUSED',
          entityType: 'Sprint',
          entityId: sprintId,
          projectId: sprint.projectId,
          previousValue: { status: prevStatus },
          newValue: {
            status: 'Paused',
            pausedAt: nowIso,
            reason: sprint.pauseReason,
            endDate: sprint.endDate,
          },
        });
        return sprint;
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/sprints/:sprintId/resume', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const sprintId = String(req.params.sprintId);
      const parsed = sprintPauseSchema.safeParse(req.body || {});
      const note = parsed.success ? parsed.data.reason : '';

      const updated = await repository.mutate((draft) => {
        const sprint = draft.sprints.find((s) => s.sprintId === sprintId);
        if (!sprint) throw new ServiceError(404, 'Sprint not found.');
        if (!canManageProject(draft, admin, sprint.projectId)) {
          throw new ServiceError(403, 'Not authorized to resume sprints in this project.');
        }
        if (sprint.status !== 'Paused') {
          throw new ServiceError(400, 'Only Paused sprints can be resumed.');
        }

        const timezone = draft.systemSettings.timezone || 'Asia/Kolkata';
        const todayInTz = getDateTimePartsInTimezone(new Date(), timezone).dateStr;
        const nowIso = new Date().toISOString();

        // Preserve authoritative Friday closing boundary: never extend a past-due Friday sprint!
        let nextStatus: SprintStatus;
        if (todayInTz > sprint.endDate) {
          nextStatus = 'Closed';
          sprint.closedAt =
            sprint.closedAt || getSprintEndBoundaryUtcIso(sprint.endDate, timezone);
        } else if (todayInTz < sprint.startDate) {
          nextStatus = 'Scheduled';
        } else {
          nextStatus = 'Active';
        }

        sprint.status = nextStatus;
        sprint.updatedAt = nowIso;
        if (!sprint.pauseHistory) sprint.pauseHistory = [];
        sprint.pauseHistory.push({
          action: 'Resumed',
          actorId: admin.userId,
          actorEmail: admin.email,
          reason: note || `Resumed as ${nextStatus}`,
          timestamp: nowIso,
        });
        sprint.pausedAt = undefined;
        sprint.pausedBy = undefined;
        sprint.pauseReason = undefined;

        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action: 'SPRINT_RESUMED',
          entityType: 'Sprint',
          entityId: sprintId,
          projectId: sprint.projectId,
          previousValue: { status: 'Paused' },
          newValue: { status: nextStatus, reason: note || undefined },
        });
        return sprint;
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/sprints/scheduler/run', requireAuth, requireSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const mgr = req.app.locals.sprintScheduler as SprintSchedulerManager;
      const runLog = await mgr.runOnce({
        trigger: 'manual',
        actorId: admin.userId,
        actorEmail: admin.email,
      });
      res.json(runLog);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/sprints/migration-report', requireAuth, requireSuperAdmin, async (_req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const store = await repository.read();
      res.json({ reports: store.sprintMigrations });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/sprints/migration-report/run', requireAuth, requireSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const report = await repository.mutate((draft) =>
        performHistoricalSprintMigration(draft, admin.email)
      );
      res.json(report);
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // HOLIDAY MANAGEMENT & BULK CSV / XLSX IMPORT
  // =========================================================================
  app.get('/api/holidays/template', requireAuth, (_req: AuthenticatedRequest, res: Response) => {
    const csv = buildHolidayTemplateCsv();
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="dayflow-holiday-template.csv"'
    );
    res.send(csv);
  });

  app.get('/api/holidays', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const viewer = req.authMember!;
      const store = await repository.read();
      let items = sanitizeHolidayListForViewer(store, viewer);

      const year = typeof req.query.year === 'string' ? req.query.year.trim() : '';
      const month = typeof req.query.month === 'string' ? req.query.month.trim() : '';
      const projectId =
        typeof req.query.projectId === 'string' ? req.query.projectId.trim() : '';
      const holidayType =
        typeof req.query.holidayType === 'string' ? req.query.holidayType.trim() : '';
      const scope = typeof req.query.scope === 'string' ? req.query.scope.trim() : '';

      if (year) {
        items = items.filter(
          (h) => h.startDate.startsWith(year) || h.endDate.startsWith(year)
        );
      }
      if (month && year) {
        const prefix = `${year}-${month.padStart(2, '0')}`;
        items = items.filter(
          (h) =>
            (h.startDate <= `${prefix}-31` && h.endDate >= `${prefix}-01`)
        );
      }
      if (projectId) {
        items = items.filter(
          (h) => h.scope === 'Global' || h.projectIds.includes(projectId)
        );
      }
      if (holidayType) {
        items = items.filter((h) => h.holidayType === holidayType);
      }
      if (scope) {
        items = items.filter((h) => h.scope === scope);
      }
      res.json({ holidays: items });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/holidays', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const parsed = holidayCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid holiday payload');
      }
      const input = parsed.data;
      if (input.endDate < input.startDate) {
        throw new ServiceError(400, 'Holiday end date cannot precede start date.');
      }
      if (input.scope === 'Project' && input.projectIds.length === 0) {
        throw new ServiceError(
          400,
          'At least one applicable project is required for project-scoped holidays.'
        );
      }

      const created = await repository.mutate((draft) => {
        const effectiveProjectIds =
          input.scope === 'Global' ? [] : Array.from(new Set(input.projectIds));
        if (
          !canManageHoliday(draft, actor, input.scope, effectiveProjectIds)
        ) {
          throw new ServiceError(
            403,
            input.scope === 'Global'
              ? 'Only Super Admin can create Global holidays.'
              : 'You are not authorized to manage holidays for one or more selected projects.'
          );
        }

        // Duplicate / overlap validation
        const conflict = draft.holidays.find((h) => {
          if (!(input.startDate <= h.endDate && input.endDate >= h.startDate)) {
            return false;
          }
          if (input.scope === 'Global' && h.scope === 'Global') return true;
          if (input.scope === 'Project' && h.scope === 'Project') {
            return h.projectIds.some((pid) => effectiveProjectIds.includes(pid));
          }
          return false;
        });
        if (conflict) {
          throw new ServiceError(
            409,
            `Date range overlaps existing holiday "${conflict.name}" (${conflict.startDate} to ${conflict.endDate}).`
          );
        }

        const nowIso = new Date().toISOString();
        const holidayId = nextEntityId(
          draft,
          'holiday',
          'HOL',
          draft.holidays.map((h) => h.holidayId)
        );
        const record: HolidayRecord = {
          holidayId,
          name: input.name,
          startDate: input.startDate,
          endDate: input.endDate,
          description: input.description,
          holidayType: input.holidayType as HolidayRecord['holidayType'],
          scope: input.scope,
          projectIds: effectiveProjectIds,
          recurringAnnually: input.recurringAnnually,
          createdBy: actor.email,
          createdByUserId: actor.userId,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        draft.holidays.push(record);
        draft.holidays.sort((a, b) => a.startDate.localeCompare(b.startDate));

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'HOLIDAY_CREATED',
          entityType: 'Holiday',
          entityId: holidayId,
          projectId: effectiveProjectIds[0],
          newValue: record,
        });
        return record;
      });
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/holidays/:holidayId', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const holidayId = String(req.params.holidayId);
      const parsed = holidayUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid holiday update');
      }
      const patch = parsed.data;

      const updated = await repository.mutate((draft) => {
        const hol = draft.holidays.find((h) => h.holidayId === holidayId);
        if (!hol) throw new ServiceError(404, 'Holiday not found.');

        const nextScope = patch.scope ?? hol.scope;
        const nextProjectIds =
          nextScope === 'Global'
            ? []
            : Array.from(new Set(patch.projectIds ?? hol.projectIds));
        if (!canManageHoliday(draft, actor, hol.scope, hol.projectIds)) {
          throw new ServiceError(403, 'Not authorized to modify this holiday.');
        }
        if (!canManageHoliday(draft, actor, nextScope, nextProjectIds)) {
          throw new ServiceError(403, 'Not authorized for target holiday scope or projects.');
        }

        const nextStart = patch.startDate ?? hol.startDate;
        const nextEnd = patch.endDate ?? hol.endDate;
        if (nextEnd < nextStart) {
          throw new ServiceError(400, 'Holiday end date cannot precede start date.');
        }

        const conflict = draft.holidays.find((h) => {
          if (h.holidayId === holidayId) return false;
          if (!(nextStart <= h.endDate && nextEnd >= h.startDate)) return false;
          if (nextScope === 'Global' && h.scope === 'Global') return true;
          if (nextScope === 'Project' && h.scope === 'Project') {
            return h.projectIds.some((pid) => nextProjectIds.includes(pid));
          }
          return false;
        });
        if (conflict) {
          throw new ServiceError(
            409,
            `Overlaps existing holiday "${conflict.name}" (${conflict.startDate} to ${conflict.endDate}).`
          );
        }

        const prev = structuredClone(hol);
        if (patch.name !== undefined) hol.name = patch.name;
        hol.startDate = nextStart;
        hol.endDate = nextEnd;
        if (patch.description !== undefined) hol.description = patch.description;
        if (patch.holidayType !== undefined) {
          hol.holidayType = patch.holidayType as HolidayRecord['holidayType'];
        }
        hol.scope = nextScope;
        hol.projectIds = nextProjectIds;
        if (patch.recurringAnnually !== undefined) {
          hol.recurringAnnually = patch.recurringAnnually;
        }
        hol.updatedAt = new Date().toISOString();

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'HOLIDAY_UPDATED',
          entityType: 'Holiday',
          entityId: holidayId,
          projectId: nextProjectIds[0],
          previousValue: prev,
          newValue: structuredClone(hol),
        });
        return hol;
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/holidays/:holidayId', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const holidayId = String(req.params.holidayId);
      await repository.mutate((draft) => {
        const idx = draft.holidays.findIndex((h) => h.holidayId === holidayId);
        if (idx === -1) throw new ServiceError(404, 'Holiday not found.');
        const hol = draft.holidays[idx];
        if (!canManageHoliday(draft, actor, hol.scope, hol.projectIds)) {
          throw new ServiceError(403, 'Not authorized to delete this holiday.');
        }
        const removed = draft.holidays.splice(idx, 1)[0];
        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'HOLIDAY_DELETED',
          entityType: 'Holiday',
          entityId: holidayId,
          projectId: hol.projectIds[0],
          previousValue: removed,
        });
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/holidays/import/preview', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const parsed = holidayImportPreviewSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid upload payload');
      }
      const store = await repository.read();
      const result = await parseAndValidateHolidayImport({
        store,
        actor,
        fileType: parsed.data.fileType,
        contentBase64: parsed.data.contentBase64,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/holidays/import/confirm', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const parsed = holidayImportConfirmSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid import confirmation payload');
      }
      const { fileName, fileType, rows } = parsed.data;

      const result = await repository.mutate((draft) => {
        const nowIso = new Date().toISOString();
        const createdIds: string[] = [];
        const skippedRows: Array<{ name: string; reason: string }> = [];

        for (const r of rows) {
          if (r.endDate < r.startDate) {
            skippedRows.push({ name: r.name, reason: 'End date precedes start date' });
            continue;
          }
          const projectIds = r.scope === 'Global' ? [] : Array.from(new Set(r.projectIds));
          if (r.scope === 'Project' && projectIds.length === 0) {
            skippedRows.push({ name: r.name, reason: 'Missing applicable project' });
            continue;
          }
          if (!canManageHoliday(draft, actor, r.scope, projectIds)) {
            skippedRows.push({ name: r.name, reason: 'Unauthorized scope or project' });
            continue;
          }

          const conflict = draft.holidays.find((h) => {
            if (!(r.startDate <= h.endDate && r.endDate >= h.startDate)) return false;
            if (r.scope === 'Global' && h.scope === 'Global') return true;
            if (r.scope === 'Project' && h.scope === 'Project') {
              return h.projectIds.some((pid) => projectIds.includes(pid));
            }
            return false;
          });
          if (conflict) {
            skippedRows.push({
              name: r.name,
              reason: `Overlaps/duplicates ${conflict.name} (${conflict.startDate})`,
            });
            continue;
          }

          const holidayId = nextEntityId(
            draft,
            'holiday',
            'HOL',
            draft.holidays.map((h) => h.holidayId)
          );
          draft.holidays.push({
            holidayId,
            name: r.name,
            startDate: r.startDate,
            endDate: r.endDate,
            description: r.description,
            holidayType: r.holidayType as HolidayRecord['holidayType'],
            scope: r.scope,
            projectIds,
            createdBy: actor.email,
            createdByUserId: actor.userId,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          createdIds.push(holidayId);
        }

        if (createdIds.length === 0) {
          throw new ServiceError(
            400,
            skippedRows[0]?.reason || 'No valid non-overlapping holiday rows could be imported.'
          );
        }

        draft.holidays.sort((a, b) => a.startDate.localeCompare(b.startDate));
        const importRecord: HolidayImportRecord = {
          importId: nextEntityId(
            draft,
            'holiday_import',
            'HIMP',
            draft.holidayImports.map((hi) => hi.importId)
          ),
          fileName,
          fileType,
          totalRows: rows.length,
          importedCount: createdIds.length,
          skippedCount: skippedRows.length,
          actorId: actor.userId,
          actorEmail: actor.email,
          importedHolidayIds: createdIds,
          createdAt: nowIso,
        };
        draft.holidayImports.unshift(importRecord);

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'HOLIDAY_BULK_IMPORTED',
          entityType: 'HolidayImport',
          entityId: importRecord.importId,
          newValue: {
            fileName,
            fileType,
            importedCount: createdIds.length,
            skippedCount: skippedRows.length,
          },
        });

        return { importRecord, importedCount: createdIds.length, skippedRows };
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // INDIVIDUAL TEAM MEMBER LEAVE MANAGEMENT (Role-Scoped Privacy)
  // =========================================================================
  app.get('/api/leaves', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const viewer = req.authMember!;
      const store = await repository.read();
      const leaves = sanitizeLeaveListForViewer(store, viewer);
      res.json({ leaves });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/leaves', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const parsed = leaveCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid leave payload');
      }
      const input = parsed.data;
      if (input.endDate < input.startDate) {
        throw new ServiceError(400, 'Leave end date cannot precede start date.');
      }
      if (input.durationType === 'Half Day' && input.startDate !== input.endDate) {
        throw new ServiceError(
          400,
          'Half-day leave must start and end on the same date.'
        );
      }
      if (input.durationType === 'Half Day' && !input.halfDayPeriod) {
        throw new ServiceError(
          400,
          'Select Morning or Afternoon for a half-day leave.'
        );
      }

      const created = await repository.mutate((draft) => {
        const target = draft.users.find((u) => u.userId === input.userId);
        if (!target) throw new ServiceError(404, 'Selected user not found.');
        if (!canManageLeaveForUser(draft, actor, input.userId)) {
          throw new ServiceError(
            403,
            'You are not authorized to record leave for this user.'
          );
        }

        // Overlap & duplicate check
        const overlap = draft.leaves.find((l) => {
          if (l.status === 'Cancelled' || l.userId !== input.userId) return false;
          if (!(input.startDate <= l.endDate && input.endDate >= l.startDate)) {
            return false;
          }
          if (
            input.durationType === 'Half Day' &&
            l.durationType === 'Half Day' &&
            l.halfDayPeriod &&
            input.halfDayPeriod &&
            l.halfDayPeriod !== input.halfDayPeriod
          ) {
            return false;
          }
          return true;
        });
        if (overlap) {
          throw new ServiceError(
            409,
            `Overlaps existing leave record (${overlap.startDate} to ${overlap.endDate}, ${overlap.leaveType}).`
          );
        }

        const nowIso = new Date().toISOString();
        const leaveId = nextEntityId(
          draft,
          'leave',
          'LVE',
          draft.leaves.map((l) => l.leaveId)
        );
        const memberProjectIds = getUserProjectIds(draft, input.userId);

        const record: LeaveRecord = {
          leaveId,
          userId: input.userId,
          startDate: input.startDate,
          endDate: input.endDate,
          leaveType: input.leaveType as LeaveRecord['leaveType'],
          durationType: input.durationType,
          halfDayPeriod:
            input.durationType === 'Half Day' ? input.halfDayPeriod : undefined,
          reason: input.reason || undefined,
          status: 'Recorded',
          projectIds: memberProjectIds,
          createdBy: actor.email,
          createdByUserId: actor.userId,
          createdByRole: actor.role,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        draft.leaves.push(record);
        draft.leaves.sort((a, b) => b.startDate.localeCompare(a.startDate));

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'LEAVE_CREATED',
          entityType: 'Leave',
          entityId: leaveId,
          projectId: memberProjectIds[0],
          newValue: {
            leaveId,
            userId: input.userId,
            startDate: input.startDate,
            endDate: input.endDate,
            leaveType: input.leaveType,
            durationType: input.durationType,
          },
        });
        return record;
      });
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/leaves/:leaveId', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const leaveId = String(req.params.leaveId);
      const parsed = leaveUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid leave update');
      }
      const patch = parsed.data;

      const updated = await repository.mutate((draft) => {
        const leave = draft.leaves.find((l) => l.leaveId === leaveId);
        if (!leave) throw new ServiceError(404, 'Leave record not found.');
        if (!canManageLeaveForUser(draft, actor, leave.userId)) {
          throw new ServiceError(403, 'Not authorized to update this leave record.');
        }

        const nextStart = patch.startDate ?? leave.startDate;
        const nextEnd = patch.endDate ?? leave.endDate;
        const nextDur = patch.durationType ?? leave.durationType;
        const nextPeriod =
          nextDur === 'Half Day'
            ? patch.halfDayPeriod === null
              ? undefined
              : patch.halfDayPeriod ?? leave.halfDayPeriod ?? 'Morning'
            : undefined;

        if (nextEnd < nextStart) {
          throw new ServiceError(400, 'Leave end date cannot precede start date.');
        }
        if (nextDur === 'Half Day' && nextStart !== nextEnd) {
          throw new ServiceError(400, 'Half-day leave must be a single date.');
        }

        const nextStatus = patch.status ?? leave.status;
        if (nextStatus !== 'Cancelled') {
          const overlap = draft.leaves.find((l) => {
            if (l.leaveId === leaveId || l.status === 'Cancelled' || l.userId !== leave.userId) {
              return false;
            }
            if (!(nextStart <= l.endDate && nextEnd >= l.startDate)) return false;
            if (
              nextDur === 'Half Day' &&
              l.durationType === 'Half Day' &&
              l.halfDayPeriod &&
              nextPeriod &&
              l.halfDayPeriod !== nextPeriod
            ) {
              return false;
            }
            return true;
          });
          if (overlap) {
            throw new ServiceError(
              409,
              `Overlaps existing leave record (${overlap.startDate} to ${overlap.endDate}).`
            );
          }
        }

        const prev = structuredClone(leave);
        leave.startDate = nextStart;
        leave.endDate = nextEnd;
        leave.durationType = nextDur;
        leave.halfDayPeriod = nextPeriod;
        if (patch.leaveType !== undefined) {
          leave.leaveType = patch.leaveType as LeaveRecord['leaveType'];
        }
        if (patch.reason !== undefined) {
          leave.reason = patch.reason || undefined;
        }
        leave.status = nextStatus;
        leave.updatedAt = new Date().toISOString();

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'LEAVE_UPDATED',
          entityType: 'Leave',
          entityId: leaveId,
          previousValue: prev,
          newValue: structuredClone(leave),
        });
        return leave;
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/leaves/:leaveId', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const leaveId = String(req.params.leaveId);
      await repository.mutate((draft) => {
        const idx = draft.leaves.findIndex((l) => l.leaveId === leaveId);
        if (idx === -1) throw new ServiceError(404, 'Leave record not found.');
        const leave = draft.leaves[idx];
        if (!canManageLeaveForUser(draft, actor, leave.userId)) {
          throw new ServiceError(403, 'Not authorized to delete this leave record.');
        }
        const removed = draft.leaves.splice(idx, 1)[0];
        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'LEAVE_DELETED',
          entityType: 'Leave',
          entityId: leaveId,
          previousValue: removed,
        });
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // SHARED WORK CALENDAR & TEAM AVAILABILITY MATRIX
  // =========================================================================
  app.get('/api/calendar', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const viewer = req.authMember!;
      const store = await repository.read();
      const timezone = store.systemSettings.timezone || 'Asia/Kolkata';
      const todayInTz = getDateTimePartsInTimezone(new Date(), timezone).dateStr;
      const defaultWeek = getWorkingWeekBounds(todayInTz);

      const startDate =
        typeof req.query.startDate === 'string' && dateRegex.test(req.query.startDate)
          ? req.query.startDate
          : defaultWeek.startDate;
      const endDate =
        typeof req.query.endDate === 'string' && dateRegex.test(req.query.endDate)
          ? req.query.endDate
          : defaultWeek.endDate;
      const projectId =
        typeof req.query.projectId === 'string' && req.query.projectId.trim()
          ? req.query.projectId.trim()
          : undefined;

      const accessibleProjects = getAccessibleProjectIds(store, viewer);
      if (projectId && !accessibleProjects.has(projectId)) {
        throw new ServiceError(403, 'Access denied for requested project.');
      }

      const manageableProjects = getManageableProjectIds(store, viewer);
      const dates = getDateRangeList(startDate, endDate);
      const workingDays = store.systemSettings.workingDays || [1, 2, 3, 4, 5];

      const memberIdsInScope = new Set<string>();
      if (viewer.role === 'SUPER_ADMIN' && !projectId) {
        for (const u of store.users) {
          if (u.status === 'Active') memberIdsInScope.add(u.userId);
        }
      } else {
        for (const m of store.projectMemberships) {
          if (
            m.membershipStatus === 'Active' &&
            (projectId ? m.projectId === projectId : accessibleProjects.has(m.projectId))
          ) {
            memberIdsInScope.add(m.userId);
          }
        }
        if (!projectId) memberIdsInScope.add(viewer.userId);
      }

      const holidaysInRange = dates.map((d) => ({
        date: d,
        holidays: projectId
          ? sanitizeHolidayListForViewer(store, viewer).filter(
              (h) =>
                (h.scope === 'Global' || h.projectIds.includes(projectId)) &&
                d >= h.startDate &&
                d <= h.endDate
            )
          : getAllRelevantHolidaysForDate(
              sanitizeHolidayListForViewer(store, viewer),
              d,
              accessibleProjects
            ),
      }));

      const members = store.users
        .filter((u) => u.status === 'Active' && memberIdsInScope.has(u.userId))
        .map((u) => {
          const memberPids = getUserProjectIds(store, u.userId);
          const sanitizedLeaves = store.leaves
            .filter((l) => l.userId === u.userId)
            .map((l) =>
              sanitizeLeaveForViewer(l, viewer, manageableProjects, memberPids)
            );
          const allRelHols = sanitizeHolidayListForViewer(store, viewer);

          const days = dates.map((d) => {
            const canSeeEntries =
              viewer.role === 'SUPER_ADMIN' ||
              u.userId === viewer.userId ||
              (viewer.role === 'ADMIN' &&
                (projectId
                  ? manageableProjects.has(projectId)
                  : memberPids.some((pid) => manageableProjects.has(pid))));

            const count = canSeeEntries
              ? store.workEntries.filter(
                  (w) =>
                    w.userId === u.userId &&
                    w.workDate === d &&
                    (projectId
                      ? w.projectId === projectId
                      : accessibleProjects.has(w.projectId))
                ).length
              : 0;

            return classifyUserDayState({
              userId: u.userId,
              date: d,
              workEntryCount: count,
              holidays: allRelHols,
              leaves: sanitizedLeaves,
              projectId,
              workingDays,
            });
          });

          return {
            userId: u.userId,
            name: u.name,
            role: u.role,
            days,
          };
        });

      const sprintsInRange = store.sprints.filter(
        (s) =>
          (projectId ? s.projectId === projectId : accessibleProjects.has(s.projectId)) &&
          s.status !== 'Archived' &&
          s.startDate <= endDate &&
          s.endDate >= startDate
      );

      res.json({
        startDate,
        endDate,
        timezone,
        dates,
        holidaysInRange,
        sprintsInRange,
        members,
      });
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // ROLE-SCOPED PROGRESS & WORK REPORTS + PERSONAL REPORT PREFERENCES
  // =========================================================================
  app.get('/api/reports/work', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const viewer = req.authMember!;
      const store = await repository.read();
      const format = typeof req.query.format === 'string' ? req.query.format.trim() : 'json';

      const semanticRaw =
        typeof req.query.semanticStatus === 'string' ? req.query.semanticStatus.trim() : '';
      const semanticStatus =
        semanticRaw === 'completed' ||
        semanticRaw === 'in_progress' ||
        semanticRaw === 'blocked'
          ? (semanticRaw as SemanticWorkStatus)
          : undefined;

      const report = queryWorkReports(store, viewer, {
        projectId:
          typeof req.query.projectId === 'string' ? req.query.projectId.trim() || undefined : undefined,
        sprintId:
          typeof req.query.sprintId === 'string' ? req.query.sprintId.trim() || undefined : undefined,
        userId:
          typeof req.query.userId === 'string' ? req.query.userId.trim() || undefined : undefined,
        semanticStatus,
        category:
          typeof req.query.category === 'string' ? req.query.category.trim() || undefined : undefined,
        startDate:
          typeof req.query.startDate === 'string' && dateRegex.test(req.query.startDate)
            ? req.query.startDate
            : undefined,
        endDate:
          typeof req.query.endDate === 'string' && dateRegex.test(req.query.endDate)
            ? req.query.endDate
            : undefined,
        search:
          typeof req.query.search === 'string' ? req.query.search : undefined,
        sortBy:
          typeof req.query.sortBy === 'string' ? req.query.sortBy : 'workDate',
        sortDir: req.query.sortDir === 'asc' ? 'asc' : 'desc',
        page: format === 'csv' ? 1 : Number(req.query.page) || 1,
        pageSize: format === 'csv' ? 10000 : Number(req.query.pageSize) || 25,
        unbounded: format === 'csv',
      });

      if (format === 'csv') {
        const pref = getOrBuildUserReportPreference(store, viewer);
        const csv = serializeReportRowsToCsv(report.rows, pref.columns);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          'attachment; filename="dayflow-work-report.csv"'
        );
        res.send(csv);
        return;
      }

      res.json(report);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/preferences/report', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const viewer = req.authMember!;
      const store = await repository.read();
      res.json(getOrBuildUserReportPreference(store, viewer));
    } catch (err) {
      next(err);
    }
  });

  app.put('/api/preferences/report', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const viewer = req.authMember!;
      const parsed = reportPreferenceSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid report preference');
      }

      const saved = await repository.mutate((draft) => {
        const nowIso = new Date().toISOString();
        const cleanedColumns = parsed.data.columns.map((c) =>
          viewer.role === 'MEMBER' && c.columnId === 'member'
            ? { ...c, visible: false }
            : c
        );
        const pref: UserReportPreference = {
          preferenceId: viewer.userId,
          userId: viewer.userId,
          roleAtSave: viewer.role,
          columns: cleanedColumns,
          defaultFilters: parsed.data.defaultFilters,
          sortBy: parsed.data.sortBy,
          sortDir: parsed.data.sortDir,
          pageSize: parsed.data.pageSize,
          updatedAt: nowIso,
        };
        const idx = draft.reportPreferences.findIndex(
          (p) => p.userId === viewer.userId
        );
        if (idx >= 0) {
          draft.reportPreferences[idx] = pref;
        } else {
          draft.reportPreferences.push(pref);
        }
        appendAudit(draft, {
          actorId: viewer.userId,
          actorEmail: viewer.email,
          actorRole: viewer.role,
          action: 'REPORT_PREFERENCE_SAVED',
          entityType: 'ReportPreference',
          entityId: viewer.userId,
        });
        return pref;
      });
      res.json(saved);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/preferences/report', requireAuth, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const viewer = req.authMember!;
      const resetPref = await repository.mutate((draft) => {
        draft.reportPreferences = draft.reportPreferences.filter(
          (p) => p.userId !== viewer.userId
        );
        appendAudit(draft, {
          actorId: viewer.userId,
          actorEmail: viewer.email,
          actorRole: viewer.role,
          action: 'REPORT_PREFERENCE_RESET',
          entityType: 'ReportPreference',
          entityId: viewer.userId,
        });
        return {
          preferenceId: viewer.userId,
          userId: viewer.userId,
          roleAtSave: viewer.role,
          columns: getDefaultReportColumns(viewer.role),
          defaultFilters: {},
          sortBy: 'workDate',
          sortDir: 'desc',
          pageSize: 25,
          updatedAt: new Date().toISOString(),
        } as UserReportPreference;
      });
      res.json(resetPref);
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // GLOBAL USER MANAGEMENT (Strict 3-Tier Role Enforcement)
  // =========================================================================
  app.post('/api/team', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const parsed = userCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid user data');
      }
      const input = parsed.data;

      if (actor.role !== 'SUPER_ADMIN' && input.role !== 'MEMBER') {
        throw new ServiceError(
          403,
          'Only a Super Admin can create or promote global Admin or Super Admin accounts.'
        );
      }

      const created = await repository.mutate((draft) => {
        if (draft.users.some((u) => u.email.toLowerCase() === input.email)) {
          throw new ServiceError(409, `A user with ${input.email} already exists.`);
        }
        const nowIso = new Date().toISOString();
        const userId = nextEntityId(
          draft,
          'user',
          'USR',
          draft.users.map((u) => u.userId),
          3
        );
        const user = {
          userId,
          email: input.email,
          name: input.name,
          role: input.role,
          status: input.status,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        draft.users.push(user);

        // Optional immediate project assignment when Admin adds a Member to an administered project
        if (input.projectId) {
          if (!canManageProject(draft, actor, input.projectId)) {
            throw new ServiceError(403, 'Not authorized to add members to that project.');
          }
          const assignedProjRole =
            input.role === 'MEMBER'
              ? 'PROJECT_MEMBER'
              : input.projectRole || 'PROJECT_MEMBER';
          draft.projectMemberships.push({
            membershipId: nextEntityId(
              draft,
              'membership',
              'PMB',
              draft.projectMemberships.map((m) => m.membershipId)
            ),
            projectId: input.projectId,
            userId: user.userId,
            projectRole: assignedProjRole,
            membershipStatus: 'Active',
            invitedBy: actor.email,
            joinedAt: nowIso,
            updatedAt: nowIso,
          });
        }

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'USER_CREATED',
          entityType: 'User',
          entityId: userId,
          projectId: input.projectId,
          newValue: user,
        });
        return user;
      });
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/team/:userId', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const userId = String(req.params.userId);
      const parsed = userUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid user update');
      }
      const patch = parsed.data;

      const updated = await repository.mutate((draft) => {
        const target = draft.users.find((u) => u.userId === userId);
        if (!target) throw new ServiceError(404, 'User not found.');

        if (actor.role !== 'SUPER_ADMIN') {
          if (target.role !== 'MEMBER') {
            throw new ServiceError(
              403,
              'Only a Super Admin can modify Admin or Super Admin accounts.'
            );
          }
          if (patch.role && patch.role !== target.role) {
            throw new ServiceError(
              403,
              'Admins cannot assign or change global user roles.'
            );
          }
          if (target.userId === actor.userId) {
            throw new ServiceError(403, 'Admins cannot modify their own global account.');
          }
        }

        // Prevent demoting/deactivating last active SUPER_ADMIN
        const activeSuperAdmins = draft.users.filter(
          (u) => u.role === 'SUPER_ADMIN' && u.status === 'Active'
        );
        if (
          target.role === 'SUPER_ADMIN' &&
          target.status === 'Active' &&
          activeSuperAdmins.length <= 1 &&
          ((patch.role && patch.role !== 'SUPER_ADMIN') || patch.status === 'Inactive')
        ) {
          throw new ServiceError(400, 'Cannot demote or deactivate the last active Super Admin.');
        }

        const prev = structuredClone(target);
        if (patch.name !== undefined) target.name = patch.name;
        if (patch.role !== undefined) target.role = patch.role;
        if (patch.status !== undefined) {
          target.status = patch.status;
          if (patch.status === 'Inactive' && draft.sessions) {
            draft.sessions = draft.sessions.filter(
              (s) => s.userId !== target.userId
            );
          }
        }
        target.updatedAt = new Date().toISOString();

        const action =
          prev.role !== target.role
            ? 'USER_ROLE_CHANGED'
            : prev.status !== target.status
            ? target.status === 'Active'
              ? 'USER_ACTIVATED'
              : 'USER_DEACTIVATED'
            : 'USER_UPDATED';

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action,
          entityType: 'User',
          entityId: userId,
          previousValue: prev,
          newValue: structuredClone(target),
        });
        return target;
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // GLOBAL WORK FIELD CONFIGURATION (SUPER ADMIN ONLY)
  // =========================================================================
  app.post('/api/work-config/fields', requireAuth, requireSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const parsed = fieldCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid field definition');
      }
      const input = parsed.data;

      const created = await repository.mutate((draft) => {
        const nowIso = new Date().toISOString();
        const fieldId = `fld_${Date.now().toString(36)}`;
        const maxOrder = draft.workFieldDefinitions.reduce(
          (m, f) => Math.max(m, f.displayOrder),
          0
        );

        const field: WorkFieldDefinition = {
          fieldId,
          label: input.label,
          fieldType: input.fieldType,
          systemRole: 'custom',
          required: input.required,
          placeholder: input.placeholder || '',
          helpText: input.helpText || '',
          validation: input.validation,
          displayOrder: maxOrder + 1,
          active: true,
          archived: false,
          defaultValue: input.defaultValue,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        draft.workFieldDefinitions.push(field);

        if (
          ['dropdown', 'multi_select', 'radio'].includes(input.fieldType) &&
          input.options
        ) {
          input.options.forEach((opt, idx) => {
            draft.workFieldOptions.push({
              optionId: `opt_${Date.now().toString(36)}_${idx}`,
              fieldId,
              label: opt.label,
              value: opt.label,
              semanticStatus: opt.semanticStatus,
              displayOrder: idx + 1,
              active: true,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          });
        }

        const version = snapshotGlobalConfigVersion(draft, admin.email);
        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action: 'WORK_FIELD_CREATED',
          entityType: 'WorkFieldConfig',
          entityId: fieldId,
          newValue: { field, configVersion: version.version },
        });
        return { field, configVersion: version.version };
      });
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/work-config/fields/:fieldId', requireAuth, requireSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const fieldId = String(req.params.fieldId);
      const parsed = fieldUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid field update');
      }
      const patch = parsed.data;

      const updated = await repository.mutate((draft) => {
        const field = draft.workFieldDefinitions.find((f) => f.fieldId === fieldId);
        if (!field) throw new ServiceError(404, 'Field definition not found.');

        const prev = structuredClone(field);
        if (patch.label !== undefined) field.label = patch.label;
        if (patch.required !== undefined) field.required = patch.required;
        if (patch.placeholder !== undefined) field.placeholder = patch.placeholder;
        if (patch.helpText !== undefined) field.helpText = patch.helpText;
        if (patch.displayOrder !== undefined) field.displayOrder = patch.displayOrder;
        if (patch.active !== undefined) field.active = patch.active;
        if (patch.archived !== undefined) {
          field.archived = patch.archived;
          if (patch.archived) field.active = false;
        }
        if (patch.defaultValue !== undefined) {
          field.defaultValue = patch.defaultValue === null ? undefined : patch.defaultValue;
        }
        if (patch.validation !== undefined) field.validation = patch.validation;
        field.updatedAt = new Date().toISOString();

        const version = snapshotGlobalConfigVersion(draft, admin.email);
        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action: 'WORK_FIELD_UPDATED',
          entityType: 'WorkFieldConfig',
          entityId: fieldId,
          previousValue: prev,
          newValue: { field: structuredClone(field), configVersion: version.version },
        });
        return { field, configVersion: version.version };
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/work-config/fields/reorder', requireAuth, requireSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const orderedIds = Array.isArray(req.body?.orderedIds)
        ? (req.body.orderedIds as string[])
        : null;
      if (!orderedIds || orderedIds.length === 0) {
        throw new ServiceError(400, 'orderedIds array is required.');
      }

      const result = await repository.mutate((draft) => {
        const nowIso = new Date().toISOString();
        orderedIds.forEach((id, idx) => {
          const f = draft.workFieldDefinitions.find((item) => item.fieldId === id);
          if (f) {
            f.displayOrder = idx + 1;
            f.updatedAt = nowIso;
          }
        });
        const version = snapshotGlobalConfigVersion(draft, admin.email);
        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action: 'WORK_FIELDS_REORDERED',
          entityType: 'WorkFieldConfig',
          entityId: `v${version.version}`,
          newValue: orderedIds,
        });
        return { configVersion: version.version };
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/work-config/options', requireAuth, requireSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const parsed = fieldOptionCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid option payload');
      }
      const input = parsed.data;

      const result = await repository.mutate((draft) => {
        const field = draft.workFieldDefinitions.find(
          (f) => f.fieldId === input.fieldId
        );
        if (!field) throw new ServiceError(404, 'Target field not found.');
        if (field.systemRole === 'status' && !input.semanticStatus) {
          throw new ServiceError(
            400,
            'Work Status options must specify a semantic meaning (completed, in_progress, or blocked).'
          );
        }

        const nowIso = new Date().toISOString();
        const maxOrder = draft.workFieldOptions
          .filter((o) => o.fieldId === input.fieldId)
          .reduce((m, o) => Math.max(m, o.displayOrder), 0);

        const opt: WorkFieldOption = {
          optionId: `opt_${Date.now().toString(36)}`,
          fieldId: input.fieldId,
          label: input.label,
          value: input.label,
          semanticStatus: input.semanticStatus,
          displayOrder: maxOrder + 1,
          active: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        draft.workFieldOptions.push(opt);

        const version = snapshotGlobalConfigVersion(draft, admin.email);
        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action: 'WORK_FIELD_OPTION_ADDED',
          entityType: 'WorkFieldConfig',
          entityId: opt.optionId,
          newValue: { option: opt, configVersion: version.version },
        });
        return { option: opt, configVersion: version.version };
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/work-config/options/:optionId', requireAuth, requireSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const optionId = String(req.params.optionId);
      const parsed = fieldOptionUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid option update');
      }
      const patch = parsed.data;

      const result = await repository.mutate((draft) => {
        const opt = draft.workFieldOptions.find((o) => o.optionId === optionId);
        if (!opt) throw new ServiceError(404, 'Option not found.');
        const prev = structuredClone(opt);
        if (patch.label !== undefined) {
          opt.label = patch.label;
          opt.value = patch.label;
        }
        if (patch.semanticStatus !== undefined) {
          opt.semanticStatus = patch.semanticStatus;
        }
        if (patch.displayOrder !== undefined) {
          opt.displayOrder = patch.displayOrder;
        }
        if (patch.active !== undefined) {
          opt.active = patch.active;
        }
        opt.updatedAt = new Date().toISOString();

        const version = snapshotGlobalConfigVersion(draft, admin.email);
        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action: 'WORK_FIELD_OPTION_UPDATED',
          entityType: 'WorkFieldConfig',
          entityId: optionId,
          previousValue: prev,
          newValue: { option: structuredClone(opt), configVersion: version.version },
        });
        return { option: opt, configVersion: version.version };
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // PROJECT-SPECIFIC WORK CONFIGURATION (Isolated per project, Project Admin)
  // =========================================================================
  app.post('/api/projects/:projectId/config/mode', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const projectId = String(req.params.projectId);
      const useProjectConfig = Boolean(req.body?.useProjectConfig);

      const result = await repository.mutate((draft) => {
        const project = draft.projects.find((p) => p.projectId === projectId);
        if (!project) throw new ServiceError(404, 'Project not found.');
        if (!canManageProject(draft, actor, projectId)) {
          throw new ServiceError(403, 'Not authorized to configure this project.');
        }
        const prev = project.useProjectConfig;
        project.useProjectConfig = useProjectConfig;
        project.updatedAt = new Date().toISOString();

        // Ensure project has at least one version snapshot when enabling project override
        const hasVersion = draft.projectConfigurationVersions.some(
          (v) => v.projectId === projectId
        );
        if (useProjectConfig && !hasVersion) {
          snapshotProjectConfigVersion(
            draft,
            projectId,
            draft.workFieldDefinitions,
            draft.workFieldOptions,
            actor.email
          );
        }

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'PROJECT_CONFIG_MODE_CHANGED',
          entityType: 'ProjectConfig',
          entityId: projectId,
          projectId,
          previousValue: { useProjectConfig: prev },
          newValue: { useProjectConfig },
        });

        return getEffectiveProjectConfig(draft, projectId);
      });

      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/projects/:projectId/config/fields', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const projectId = String(req.params.projectId);
      const parsed = fieldCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid field definition');
      }
      const input = parsed.data;

      const created = await repository.mutate((draft) => {
        if (!canManageProject(draft, actor, projectId)) {
          throw new ServiceError(403, 'Not authorized to configure fields for this project.');
        }
        const currentCfg = getEffectiveProjectConfig(draft, projectId);
        const fields = structuredClone(currentCfg.fields);
        const options = structuredClone(currentCfg.options);

        const nowIso = new Date().toISOString();
        const fieldId = `pfld_${Date.now().toString(36)}`;
        const maxOrder = fields.reduce((m, f) => Math.max(m, f.displayOrder), 0);

        const field: WorkFieldDefinition = {
          fieldId,
          label: input.label,
          fieldType: input.fieldType,
          systemRole: 'custom',
          required: input.required,
          placeholder: input.placeholder || '',
          helpText: input.helpText || '',
          validation: input.validation,
          displayOrder: maxOrder + 1,
          active: true,
          archived: false,
          defaultValue: input.defaultValue,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        fields.push(field);

        if (
          ['dropdown', 'multi_select', 'radio'].includes(input.fieldType) &&
          input.options
        ) {
          input.options.forEach((opt, idx) => {
            options.push({
              optionId: `popt_${Date.now().toString(36)}_${idx}`,
              fieldId,
              label: opt.label,
              value: opt.label,
              semanticStatus: opt.semanticStatus,
              displayOrder: idx + 1,
              active: true,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          });
        }

        const version = snapshotProjectConfigVersion(
          draft,
          projectId,
          fields,
          options,
          actor.email
        );

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'PROJECT_FIELD_CREATED',
          entityType: 'ProjectConfig',
          entityId: fieldId,
          projectId,
          newValue: { field, version: version.version },
        });
        return { field, version: version.version };
      });
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/projects/:projectId/config/fields/:fieldId', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const projectId = String(req.params.projectId);
      const fieldId = String(req.params.fieldId);
      const parsed = fieldUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid field update');
      }
      const patch = parsed.data;

      const updated = await repository.mutate((draft) => {
        if (!canManageProject(draft, actor, projectId)) {
          throw new ServiceError(403, 'Not authorized to configure fields for this project.');
        }
        const currentCfg = getEffectiveProjectConfig(draft, projectId);
        const fields = structuredClone(currentCfg.fields);
        const options = structuredClone(currentCfg.options);

        const field = fields.find((f) => f.fieldId === fieldId);
        if (!field) throw new ServiceError(404, 'Field not found in project configuration.');

        const prev = structuredClone(field);
        if (patch.label !== undefined) field.label = patch.label;
        if (patch.required !== undefined) field.required = patch.required;
        if (patch.placeholder !== undefined) field.placeholder = patch.placeholder;
        if (patch.helpText !== undefined) field.helpText = patch.helpText;
        if (patch.displayOrder !== undefined) field.displayOrder = patch.displayOrder;
        if (patch.active !== undefined) field.active = patch.active;
        if (patch.archived !== undefined) {
          field.archived = patch.archived;
          if (patch.archived) field.active = false;
        }
        if (patch.defaultValue !== undefined) {
          field.defaultValue = patch.defaultValue === null ? undefined : patch.defaultValue;
        }
        if (patch.validation !== undefined) field.validation = patch.validation;
        field.updatedAt = new Date().toISOString();

        const version = snapshotProjectConfigVersion(
          draft,
          projectId,
          fields,
          options,
          actor.email
        );

        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'PROJECT_FIELD_UPDATED',
          entityType: 'ProjectConfig',
          entityId: fieldId,
          projectId,
          previousValue: prev,
          newValue: { field, version: version.version },
        });
        return { field, version: version.version };
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/projects/:projectId/config/fields/reorder', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const projectId = String(req.params.projectId);
      const orderedIds = Array.isArray(req.body?.orderedIds)
        ? (req.body.orderedIds as string[])
        : null;
      if (!orderedIds || orderedIds.length === 0) {
        throw new ServiceError(400, 'orderedIds array is required.');
      }

      const result = await repository.mutate((draft) => {
        if (!canManageProject(draft, actor, projectId)) {
          throw new ServiceError(403, 'Not authorized to reorder fields for this project.');
        }
        const currentCfg = getEffectiveProjectConfig(draft, projectId);
        const fields = structuredClone(currentCfg.fields);
        const options = structuredClone(currentCfg.options);
        const nowIso = new Date().toISOString();

        orderedIds.forEach((id, idx) => {
          const f = fields.find((item) => item.fieldId === id);
          if (f) {
            f.displayOrder = idx + 1;
            f.updatedAt = nowIso;
          }
        });

        const version = snapshotProjectConfigVersion(
          draft,
          projectId,
          fields,
          options,
          actor.email
        );
        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'PROJECT_FIELDS_REORDERED',
          entityType: 'ProjectConfig',
          entityId: projectId,
          projectId,
          newValue: { orderedIds, version: version.version },
        });
        return { version: version.version };
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/projects/:projectId/config/options', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const projectId = String(req.params.projectId);
      const parsed = fieldOptionCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid option payload');
      }
      const input = parsed.data;

      const result = await repository.mutate((draft) => {
        if (!canManageProject(draft, actor, projectId)) {
          throw new ServiceError(403, 'Not authorized to configure options for this project.');
        }
        const currentCfg = getEffectiveProjectConfig(draft, projectId);
        const fields = structuredClone(currentCfg.fields);
        const options = structuredClone(currentCfg.options);

        const field = fields.find((f) => f.fieldId === input.fieldId);
        if (!field) throw new ServiceError(404, 'Target field not found in project config.');
        if (field.systemRole === 'status' && !input.semanticStatus) {
          throw new ServiceError(400, 'Work Status options require a semantic status.');
        }

        const nowIso = new Date().toISOString();
        const maxOrder = options
          .filter((o) => o.fieldId === input.fieldId)
          .reduce((m, o) => Math.max(m, o.displayOrder), 0);

        const opt: WorkFieldOption = {
          optionId: `popt_${Date.now().toString(36)}`,
          fieldId: input.fieldId,
          label: input.label,
          value: input.label,
          semanticStatus: input.semanticStatus,
          displayOrder: maxOrder + 1,
          active: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        options.push(opt);

        const version = snapshotProjectConfigVersion(
          draft,
          projectId,
          fields,
          options,
          actor.email
        );
        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'PROJECT_OPTION_ADDED',
          entityType: 'ProjectConfig',
          entityId: opt.optionId,
          projectId,
          newValue: { option: opt, version: version.version },
        });
        return { option: opt, version: version.version };
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/projects/:projectId/config/options/:optionId', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const projectId = String(req.params.projectId);
      const optionId = String(req.params.optionId);
      const parsed = fieldOptionUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid option update');
      }
      const patch = parsed.data;

      const result = await repository.mutate((draft) => {
        if (!canManageProject(draft, actor, projectId)) {
          throw new ServiceError(403, 'Not authorized to configure options for this project.');
        }
        const currentCfg = getEffectiveProjectConfig(draft, projectId);
        const fields = structuredClone(currentCfg.fields);
        const options = structuredClone(currentCfg.options);

        const opt = options.find((o) => o.optionId === optionId);
        if (!opt) throw new ServiceError(404, 'Option not found in project configuration.');

        const prev = structuredClone(opt);
        if (patch.label !== undefined) {
          opt.label = patch.label;
          opt.value = patch.label;
        }
        if (patch.semanticStatus !== undefined) opt.semanticStatus = patch.semanticStatus;
        if (patch.displayOrder !== undefined) opt.displayOrder = patch.displayOrder;
        if (patch.active !== undefined) opt.active = patch.active;
        opt.updatedAt = new Date().toISOString();

        const version = snapshotProjectConfigVersion(
          draft,
          projectId,
          fields,
          options,
          actor.email
        );
        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'PROJECT_OPTION_UPDATED',
          entityType: 'ProjectConfig',
          entityId: optionId,
          projectId,
          previousValue: prev,
          newValue: { option: opt, version: version.version },
        });
        return { option: opt, version: version.version };
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // SPRINT-BASED WEEKLY SUMMARY GENERATOR (Project & Role Scoped)
  // =========================================================================
  app.post('/api/reports/weekly-summary', requireAuth, requireAdminOrSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.authMember!;
      const sprintIds = Array.isArray(req.body?.sprintIds)
        ? (req.body.sprintIds as unknown[])
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim())
        : undefined;
      const weekStart =
        typeof req.body?.weekStart === 'string' && dateRegex.test(req.body.weekStart)
          ? req.body.weekStart
          : undefined;
      const weekEnd =
        typeof req.body?.weekEnd === 'string' && dateRegex.test(req.body.weekEnd)
          ? req.body.weekEnd
          : undefined;
      const projectId =
        typeof req.body?.projectId === 'string' && req.body.projectId.trim()
          ? req.body.projectId.trim()
          : undefined;

      if (weekStart && weekEnd && weekEnd < weekStart) {
        throw new ServiceError(400, 'Reporting week end date cannot precede start date.');
      }

      const store = await repository.read();
      const summary = generateWeeklyTeamUpdate(store, actor, {
        sprintIds,
        weekStart,
        weekEnd,
        projectId,
      });

      await repository.mutate((draft) => {
        appendAudit(draft, {
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          action: 'WEEKLY_SUMMARY_GENERATED',
          entityType: 'WeeklySummary',
          entityId:
            summary.usedSprintIds.length > 0
              ? summary.usedSprintIds.join(',')
              : `${summary.periodStart}_to_${summary.periodEnd}`,
          projectId,
          newValue: {
            selectionMode: summary.selectionMode,
            usedSprintIds: summary.usedSprintIds,
            completedCount: summary.completedCount,
            inProgressCount: summary.inProgressCount,
          },
        });
      });

      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  // =========================================================================
  // SYSTEM SETTINGS & GOOGLE SHEETS (SUPER ADMIN ONLY)
  // =========================================================================
  app.patch('/api/settings', requireAuth, requireSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const parsed = settingsUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ServiceError(400, parsed.error.issues[0]?.message || 'Invalid settings payload');
      }
      const patch = parsed.data;

      const updated = await repository.mutate((draft) => {
        const prev = structuredClone(draft.systemSettings);
        const nextSprintConfig = patch.sprintConfig
          ? {
              ...DEFAULT_SPRINT_CONFIG,
              ...(draft.systemSettings.sprintConfig || {}),
              ...patch.sprintConfig,
            }
          : draft.systemSettings.sprintConfig;

        draft.systemSettings = {
          ...draft.systemSettings,
          ...patch,
          sprintConfig: nextSprintConfig,
          workingDays: [1, 2, 3, 4, 5],
          calendarConfigVersion:
            (draft.systemSettings.calendarConfigVersion || 1) + 1,
        };
        const action =
          prev.timezone !== draft.systemSettings.timezone
            ? 'TIMEZONE_UPDATED'
            : patch.sprintConfig
            ? 'SPRINT_CONFIG_UPDATED'
            : 'SYSTEM_SETTINGS_UPDATED';

        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action,
          entityType: 'SystemSettings',
          entityId: 'GLOBAL',
          previousValue: prev,
          newValue: structuredClone(draft.systemSettings),
        });
        return draft.systemSettings;
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/sheets/create', requireAuth, requireSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const accessToken = req.googleAccessToken;
      if (!accessToken) {
        throw new ServiceError(
          401,
          'Google Workspace authorization token missing. Re-authorize your Google session to create the spreadsheet.'
        );
      }

      const store = await repository.read();
      const title =
        typeof req.body?.title === 'string' && req.body.title.trim()
          ? req.body.title.trim()
          : `${store.systemSettings.companyName} — DayFlow Store`;

      const { spreadsheetId, spreadsheetUrl } = await createDayFlowSpreadsheet(
        accessToken,
        title
      );
      const syncRes = await syncStoreToGoogleSheet(accessToken, spreadsheetId, store);

      const settings = await repository.mutate((draft) => {
        draft.systemSettings.linkedSpreadsheetId = spreadsheetId;
        draft.systemSettings.linkedSpreadsheetUrl = spreadsheetUrl;
        draft.systemSettings.lastSheetsSyncAt = new Date().toISOString();
        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action: 'GOOGLE_SHEET_CREATED',
          entityType: 'SheetsSync',
          entityId: spreadsheetId,
          newValue: { spreadsheetId, updatedCells: syncRes.updatedCells },
        });
        return draft.systemSettings;
      });

      res.json({
        spreadsheetId,
        spreadsheetUrl,
        updatedCells: syncRes.updatedCells,
        systemSettings: settings,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/sheets/link', requireAuth, requireSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const accessToken = req.googleAccessToken;
      if (!accessToken) {
        throw new ServiceError(401, 'Google Workspace access token missing.');
      }
      const spreadsheetId = String(req.body?.spreadsheetId || '').trim();
      if (!spreadsheetId) {
        throw new ServiceError(400, 'Spreadsheet ID is required.');
      }
      const meta = await getSpreadsheetMetadata(accessToken, spreadsheetId);
      const settings = await repository.mutate((draft) => {
        draft.systemSettings.linkedSpreadsheetId = spreadsheetId;
        draft.systemSettings.linkedSpreadsheetUrl = meta.spreadsheetUrl;
        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action: 'GOOGLE_SHEET_LINKED',
          entityType: 'SheetsSync',
          entityId: spreadsheetId,
          newValue: { title: meta.title, sheetTitles: meta.sheetTitles },
        });
        return draft.systemSettings;
      });
      res.json({ meta, systemSettings: settings });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/sheets/sync', requireAuth, requireSuperAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const admin = req.authMember!;
      const accessToken = req.googleAccessToken;
      if (!accessToken) {
        throw new ServiceError(401, 'Google Workspace access token missing.');
      }
      const store = await repository.read();
      const spreadsheetId = store.systemSettings.linkedSpreadsheetId;
      if (!spreadsheetId) {
        throw new ServiceError(400, 'No Google Sheet is linked yet.');
      }
      const syncRes = await syncStoreToGoogleSheet(accessToken, spreadsheetId, store);
      const settings = await repository.mutate((draft) => {
        draft.systemSettings.lastSheetsSyncAt = new Date().toISOString();
        appendAudit(draft, {
          actorId: admin.userId,
          actorEmail: admin.email,
          actorRole: admin.role,
          action: 'GOOGLE_SHEET_SYNCED',
          entityType: 'SheetsSync',
          entityId: spreadsheetId,
          newValue: { updatedCells: syncRes.updatedCells },
        });
        return draft.systemSettings;
      });
      res.json({ ...syncRes, systemSettings: settings });
    } catch (err) {
      next(err);
    }
  });

  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ServiceError) {
      res.status(err.status).json({
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.details ? err.details : {}),
      });
      return;
    }
    console.error('Unhandled API error:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Internal server error',
    });
  });

  return app;
}

async function startServer() {
  const repository = await createActiveRepository();
  const app = createApiApp(repository);
  const httpServer = http.createServer(app);

  if (!IS_PROD) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`DayFlow server listening on http://0.0.0.0:${PORT}`);
    const scheduler = app.locals.sprintScheduler as SprintSchedulerManager | undefined;
    if (scheduler) {
      void scheduler.start();
    }
  });

  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}, shutting down DayFlow server...`);
    const scheduler = app.locals.sprintScheduler as SprintSchedulerManager | undefined;
    if (scheduler) {
      await scheduler.stop().catch(() => undefined);
    }
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

const isMainEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainEntry) {
  startServer().catch((err) => {
    console.error('Fatal server startup error:', err);
    process.exit(1);
  });
}
