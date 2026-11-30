import type {
  AuditLogEntry,
  AuthMode,
  DailySubmission,
  ProjectConfigurationVersion,
  ProjectInvitation,
  ProjectMembership,
  ProjectSummary,
  SprintOverviewSummary,
  SystemSettings,
  TeamDailyOverviewRow,
  UserRecord,
  WorkEntry,
  WorkFieldConfigVersion,
  WorkFieldDefinition,
  WorkFieldOption,
} from '../types';
import { getFreshIdToken, getInMemoryAccessToken } from './firebase';

export interface EffectiveProjectConfig {
  version: number;
  fields: WorkFieldDefinition[];
  options: WorkFieldOption[];
  isProjectOverride: boolean;
}

export interface BootstrapPayload {
  currentUser: UserRecord;
  todayInTz: string;
  timeInTz: string;
  systemSettings: SystemSettings;
  users: UserRecord[];
  projects: ProjectSummary[];
  projectMemberships: ProjectMembership[];
  projectInvitations: ProjectInvitation[];
  projectConfigs: Record<string, EffectiveProjectConfig>;
  projectConfigurationVersions: ProjectConfigurationVersion[];
  sprints: SprintOverviewSummary[];
  teamDailyOverview: TeamDailyOverviewRow[];
  workEntries: WorkEntry[];
  dailySubmissions: DailySubmission[];
  workFieldDefinitions: WorkFieldDefinition[];
  workFieldOptions: WorkFieldOption[];
  workFieldConfigurationVersions: WorkFieldConfigVersion[];
  auditLogs: AuditLogEntry[];
}

export interface AuthStatusPayload {
  needsSetup: boolean;
  companyName: string;
  authMode: AuthMode;
}

export type EmailLoginResponse =
  | {
      status: 'authenticated';
      user: UserRecord;
    }
  | {
      status: 'password_required' | 'set_password_required';
      email: string;
      name: string;
    };

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set('X-Requested-With', 'DayFlow');

  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  // Optional Firebase ID token if a Super Admin connected Google Workspace;
  // primary authentication uses the persistent HttpOnly session cookie.
  const idToken = await getFreshIdToken().catch(() => null);
  if (idToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${idToken}`);
  }

  const accessToken = getInMemoryAccessToken();
  if (accessToken) {
    headers.set('X-Google-Access-Token', accessToken);
  }

  const res = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers,
  });

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }

  if (!res.ok) {
    const msg =
      (data &&
      typeof data === 'object' &&
      'error' in data &&
      typeof (data as { error?: unknown }).error === 'string'
        ? (data as { error: string }).error
        : null) || `Request failed (${res.status})`;
    throw new ApiError(res.status, msg);
  }

  return data as T;
}

export function fetchAuthStatus(): Promise<AuthStatusPayload> {
  return apiRequest<AuthStatusPayload>('/api/auth/status');
}

export function setupWorkspace(payload: {
  name: string;
  email: string;
  password: string;
  companyName?: string;
}): Promise<{ status: 'authenticated'; user: UserRecord }> {
  return apiRequest<{ status: 'authenticated'; user: UserRecord }>('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function loginWithEmail(payload: {
  email: string;
  password?: string;
}): Promise<EmailLoginResponse> {
  return apiRequest<EmailLoginResponse>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function logoutSession(): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>('/api/auth/logout', {
    method: 'POST',
  });
}

export function revokeOtherSessions(): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>('/api/auth/revoke-other-sessions', {
    method: 'POST',
  });
}

export function updateProfilePassword(payload: {
  currentPassword?: string;
  newPassword: string;
}): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>('/api/profile/password', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function fetchBootstrap(): Promise<BootstrapPayload> {
  return apiRequest<BootstrapPayload>('/api/bootstrap');
}

export function getEntryFieldsFromBootstrap(
  data: BootstrapPayload,
  entry: WorkEntry
): WorkFieldDefinition[] {
  const project = data.projects.find((p) => p.projectId === entry.projectId);
  const usedProjectSnapshot =
    entry.configScope === 'project' ||
    (entry.configScope !== 'global' &&
      (Boolean(project?.useProjectConfig) ||
        Object.keys(entry.fieldValues || {}).some((k) => k.startsWith('pfld_'))));

  if (usedProjectSnapshot) {
    const pv = data.projectConfigurationVersions.find(
      (v) => v.projectId === entry.projectId && v.version === entry.configVersion
    );
    if (pv) {
      return pv.configurationData.fields
        .slice()
        .sort((a, b) => a.displayOrder - b.displayOrder);
    }
  }
  const found = data.workFieldConfigurationVersions.find(
    (v) => v.version === entry.configVersion
  );
  return (found ? found.fields : data.workFieldDefinitions)
    .slice()
    .sort((a, b) => a.displayOrder - b.displayOrder);
}

export function formatUtcInTimezone(utcIso: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: timezone,
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(new Date(utcIso));
  } catch {
    return new Date(utcIso).toLocaleString();
  }
}

export function getWeekBounds(dateStr: string): { weekStart: string; weekEnd: string } {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const wd = dt.getUTCDay();
  const diffToMon = wd === 0 ? -6 : 1 - wd;
  const mon = new Date(Date.UTC(y, m - 1, d + diffToMon));
  const sun = new Date(Date.UTC(y, m - 1, d + diffToMon + 6));
  return {
    weekStart: mon.toISOString().slice(0, 10),
    weekEnd: sun.toISOString().slice(0, 10),
  };
}

export function shiftIsoDate(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

export function isHttpUrl(val: string): boolean {
  return /^https?:\/\//i.test(val.trim());
}
