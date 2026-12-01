import {
  getDateRangeList,
  getDefaultSummarySprints,
  getNextWorkingWeek,
  getPreviousWorkingWeek,
  getSprintWorkingWeekKey,
  getWorkingWeekBounds,
  getWorkingWeekDates,
  isWeekendDate,
  normalizeSprintName,
  shiftIsoDate,
  suggestSprintSchedule,
  type DayClassification,
  type UserDayAvailability,
} from '../../shared/workCalendar';
import type {
  AuditLogEntry,
  AuthMode,
  DailySubmission,
  HolidayImportRecord,
  HolidayImportRowPreview,
  HolidayRecord,
  LeaveRecord,
  ProjectConfigurationVersion,
  ProjectInvitation,
  ProjectMembership,
  ProjectSummary,
  ReportColumnPreference,
  ReportFilterPreferences,
  SchedulerExecutionLog,
  SemanticWorkStatus,
  SprintMigrationReport,
  SprintOverviewSummary,
  SystemSettings,
  TeamDailyOverviewRow,
  UserRecord,
  UserReportPreference,
  WorkEntry,
  WorkFieldConfigVersion,
  WorkFieldDefinition,
  WorkFieldOption,
} from '../types';
import { getFreshIdToken, getInMemoryAccessToken } from './firebase';

export {
  getDateRangeList,
  getDefaultSummarySprints,
  getNextWorkingWeek,
  getPreviousWorkingWeek,
  getSprintWorkingWeekKey,
  getWorkingWeekBounds,
  getWorkingWeekDates,
  isWeekendDate,
  normalizeSprintName,
  shiftIsoDate,
  suggestSprintSchedule,
};
export type { DayClassification, UserDayAvailability };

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
  holidays: HolidayRecord[];
  holidayImports: HolidayImportRecord[];
  leaves: LeaveRecord[];
  reportPreference: UserReportPreference;
  schedulerRuns: SchedulerExecutionLog[];
  sprintMigrations: SprintMigrationReport[];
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

export interface TeamCalendarResponse {
  startDate: string;
  endDate: string;
  timezone: string;
  dates: string[];
  holidaysInRange: Array<{ date: string; holidays: HolidayRecord[] }>;
  sprintsInRange: SprintOverviewSummary[];
  members: Array<{
    userId: string;
    name: string;
    role: string;
    days: UserDayAvailability[];
  }>;
}

export interface WorkReportRow {
  workId: string;
  workDate: string;
  projectId: string;
  projectName: string;
  userId: string;
  memberName: string;
  summary: string;
  details: string;
  category: string;
  status: string;
  semanticStatus: SemanticWorkStatus;
  sprintId: string;
  sprintName: string;
  adoReference: string;
  createdBy: string;
  createdByUserId: string;
  createdByRole: string;
  isAdminAttributed: boolean;
  historicalCorrectionReason?: string;
  isHolidayException?: boolean;
  holidayExceptionReason?: string;
  holidayNames?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkReportResponse {
  rows: WorkReportRow[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  summaryCounts: {
    total: number;
    completed: number;
    inProgress: number;
    blocked: number;
    adminAttributed: number;
    categoryBreakdown: Array<{ category: string; count: number }>;
  };
}

export interface HolidayImportPreviewResponse {
  previews: HolidayImportRowPreview[];
  summary: {
    totalRows: number;
    validCount: number;
    invalidCount: number;
    duplicateCount: number;
    overlapCount: number;
  };
}

export interface SummaryApiResponse {
  empty: boolean;
  completedCount: number;
  inProgressCount: number;
  text: string;
  message?: string;
  selectionMode: string;
  selectionLabel: string;
  usedSprintIds: string[];
  periodStart?: string;
  periodEnd?: string;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  existingSprint?: SprintOverviewSummary;
  holidayNames?: string[];

  constructor(
    status: number,
    message: string,
    extras?: {
      code?: string;
      existingSprint?: SprintOverviewSummary;
      holidayNames?: string[];
    }
  ) {
    super(message);
    this.status = status;
    this.code = extras?.code;
    this.existingSprint = extras?.existingSprint;
    this.holidayNames = extras?.holidayNames;
  }
}

export function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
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
    const obj =
      data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
    const msg =
      (obj && typeof obj.error === 'string' ? obj.error : null) ||
      `Request failed (${res.status})`;
    const code = obj && typeof obj.code === 'string' ? obj.code : undefined;
    const details =
      obj && obj.details && typeof obj.details === 'object'
        ? (obj.details as Record<string, unknown>)
        : undefined;
    const existingSprint = (
      (obj?.existingSprint && typeof obj.existingSprint === 'object'
        ? obj.existingSprint
        : details?.existingSprint) as SprintOverviewSummary | undefined
    );
    const holidayNames = Array.isArray(details?.holidayNames)
      ? (details.holidayNames as string[])
      : undefined;

    throw new ApiError(res.status, msg, {
      code,
      existingSprint,
      holidayNames,
    });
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

// --- Sprint Actions ---
export function pauseSprint(
  sprintId: string,
  reason: string
): Promise<SprintOverviewSummary> {
  return apiRequest<SprintOverviewSummary>(`/api/sprints/${sprintId}/pause`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

export function resumeSprint(
  sprintId: string,
  reason?: string
): Promise<SprintOverviewSummary> {
  return apiRequest<SprintOverviewSummary>(`/api/sprints/${sprintId}/resume`, {
    method: 'POST',
    body: JSON.stringify({ reason: reason || '' }),
  });
}

export function cloneSprint(
  sprintId: string,
  payload: {
    projectId?: string;
    name?: string;
    sprintNumber?: number;
    financialYear?: string;
    startDate?: string;
    endDate?: string;
    objective?: string;
    status?: 'Scheduled' | 'Active';
    idempotencyKey?: string;
  }
): Promise<SprintOverviewSummary> {
  return apiRequest<SprintOverviewSummary>(`/api/sprints/${sprintId}/clone`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function runSprintScheduler(): Promise<SchedulerExecutionLog> {
  return apiRequest<SchedulerExecutionLog>('/api/sprints/scheduler/run', {
    method: 'POST',
  });
}

export function runSprintMigrationReport(): Promise<SprintMigrationReport> {
  return apiRequest<SprintMigrationReport>('/api/sprints/migration-report/run', {
    method: 'POST',
  });
}

// --- Holiday Management ---
export function createHoliday(payload: {
  name: string;
  startDate: string;
  endDate: string;
  description?: string;
  holidayType: string;
  scope: 'Global' | 'Project';
  projectIds: string[];
  recurringAnnually?: boolean;
}): Promise<HolidayRecord> {
  return apiRequest<HolidayRecord>('/api/holidays', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateHoliday(
  holidayId: string,
  payload: Partial<{
    name: string;
    startDate: string;
    endDate: string;
    description: string;
    holidayType: string;
    scope: 'Global' | 'Project';
    projectIds: string[];
    recurringAnnually: boolean;
  }>
): Promise<HolidayRecord> {
  return apiRequest<HolidayRecord>(`/api/holidays/${holidayId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export function deleteHoliday(holidayId: string): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>(`/api/holidays/${holidayId}`, {
    method: 'DELETE',
  });
}

export function previewHolidayImport(payload: {
  fileName?: string;
  fileType: 'csv' | 'xlsx';
  contentBase64: string;
}): Promise<HolidayImportPreviewResponse> {
  return apiRequest<HolidayImportPreviewResponse>('/api/holidays/import/preview', {
    method: 'POST',
    body: JSON.stringify({
      fileName: payload.fileName || `holidays.${payload.fileType}`,
      fileType: payload.fileType,
      contentBase64: payload.contentBase64,
    }),
  });
}

export function confirmHolidayImport(payload: {
  fileName: string;
  fileType: 'csv' | 'xlsx';
  rows: Array<{
    name: string;
    startDate: string;
    endDate: string;
    description?: string;
    holidayType: string;
    scope: 'Global' | 'Project';
    projectIds: string[];
  }>;
}): Promise<{
  importRecord: HolidayImportRecord;
  importedCount: number;
  skippedRows: Array<{ name: string; reason: string }>;
}> {
  return apiRequest('/api/holidays/import/confirm', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

// --- Leave Management ---
export function createLeave(payload: {
  userId: string;
  startDate: string;
  endDate: string;
  leaveType: string;
  durationType: 'Full Day' | 'Half Day';
  halfDayPeriod?: 'Morning' | 'Afternoon';
  reason?: string;
}): Promise<LeaveRecord> {
  return apiRequest<LeaveRecord>('/api/leaves', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateLeave(
  leaveId: string,
  payload: Partial<{
    startDate: string;
    endDate: string;
    leaveType: string;
    durationType: 'Full Day' | 'Half Day';
    halfDayPeriod: 'Morning' | 'Afternoon' | null;
    reason: string;
    status: 'Recorded' | 'Cancelled';
  }>
): Promise<LeaveRecord> {
  return apiRequest<LeaveRecord>(`/api/leaves/${leaveId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export function deleteLeave(leaveId: string): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>(`/api/leaves/${leaveId}`, {
    method: 'DELETE',
  });
}

// --- Calendar ---
export function fetchTeamCalendar(params: {
  startDate: string;
  endDate: string;
  projectId?: string;
}): Promise<TeamCalendarResponse> {
  const qs = new URLSearchParams();
  qs.set('startDate', params.startDate);
  qs.set('endDate', params.endDate);
  if (params.projectId) qs.set('projectId', params.projectId);
  return apiRequest<TeamCalendarResponse>(`/api/calendar?${qs.toString()}`);
}

// --- Reports & User Report Preferences ---
export function fetchWorkReports(params: {
  projectId?: string;
  sprintId?: string;
  userId?: string;
  semanticStatus?: SemanticWorkStatus;
  category?: string;
  startDate?: string;
  endDate?: string;
  search?: string;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
}): Promise<WorkReportResponse> {
  const qs = new URLSearchParams();
  if (params.projectId) qs.set('projectId', params.projectId);
  if (params.sprintId) qs.set('sprintId', params.sprintId);
  if (params.userId) qs.set('userId', params.userId);
  if (params.semanticStatus) qs.set('semanticStatus', params.semanticStatus);
  if (params.category) qs.set('category', params.category);
  if (params.startDate) qs.set('startDate', params.startDate);
  if (params.endDate) qs.set('endDate', params.endDate);
  if (params.search) qs.set('search', params.search);
  if (params.sortBy) qs.set('sortBy', params.sortBy);
  if (params.sortDir) qs.set('sortDir', params.sortDir);
  if (params.page) qs.set('page', String(params.page));
  if (params.pageSize) qs.set('pageSize', String(params.pageSize));
  return apiRequest<WorkReportResponse>(`/api/reports/work?${qs.toString()}`);
}

export function buildReportCsvExportUrl(params: {
  projectId?: string;
  sprintId?: string;
  userId?: string;
  semanticStatus?: SemanticWorkStatus;
  category?: string;
  startDate?: string;
  endDate?: string;
  search?: string;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
}): string {
  const qs = new URLSearchParams();
  qs.set('format', 'csv');
  if (params.projectId) qs.set('projectId', params.projectId);
  if (params.sprintId) qs.set('sprintId', params.sprintId);
  if (params.userId) qs.set('userId', params.userId);
  if (params.semanticStatus) qs.set('semanticStatus', params.semanticStatus);
  if (params.category) qs.set('category', params.category);
  if (params.startDate) qs.set('startDate', params.startDate);
  if (params.endDate) qs.set('endDate', params.endDate);
  if (params.search) qs.set('search', params.search);
  if (params.sortBy) qs.set('sortBy', params.sortBy);
  if (params.sortDir) qs.set('sortDir', params.sortDir);
  return `/api/reports/work?${qs.toString()}`;
}

export function saveReportPreference(payload: {
  columns: ReportColumnPreference[];
  defaultFilters: ReportFilterPreferences;
  sortBy: string;
  sortDir: 'asc' | 'desc';
  pageSize: number;
}): Promise<UserReportPreference> {
  return apiRequest<UserReportPreference>('/api/preferences/report', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function resetReportPreference(): Promise<UserReportPreference> {
  return apiRequest<UserReportPreference>('/api/preferences/report', {
    method: 'DELETE',
  });
}

// --- Weekly Team Update ---
export function generateWeeklySummary(payload: {
  sprintIds?: string[];
  weekStart?: string;
  weekEnd?: string;
  projectId?: string;
}): Promise<SummaryApiResponse> {
  return apiRequest<SummaryApiResponse>('/api/reports/weekly-summary', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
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

/**
 * Authoritative Monday–Friday working week bounds (never Mon–Sun).
 */
export function getWeekBounds(dateStr: string): { weekStart: string; weekEnd: string } {
  const bounds = getWorkingWeekBounds(dateStr);
  return {
    weekStart: bounds.startDate,
    weekEnd: bounds.endDate,
  };
}

export function isHttpUrl(val: string): boolean {
  return /^https?:\/\//i.test(val.trim());
}
