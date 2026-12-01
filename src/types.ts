export type UserRole = 'SUPER_ADMIN' | 'ADMIN' | 'MEMBER';
export type ProjectRole = 'PROJECT_ADMIN' | 'PROJECT_MEMBER';
export type AccountStatus = 'Active' | 'Inactive';
export type ProjectStatus = 'Active' | 'Inactive' | 'Archived';
export type InvitationStatus = 'Pending' | 'Accepted' | 'Revoked' | 'Expired';
export type SprintStatus =
  | 'Scheduled'
  | 'Active'
  | 'Paused'
  | 'Closed'
  | 'Archived';
export type AuthMode = 'email_only' | 'password_required';

export type HolidayType =
  | 'Public Holiday'
  | 'Company Holiday'
  | 'Project Holiday'
  | 'Optional Holiday';
export type HolidayScope = 'Global' | 'Project';

export type LeaveType =
  | 'Annual Leave'
  | 'Sick Leave'
  | 'Personal Leave'
  | 'Casual Leave'
  | 'Unpaid Leave'
  | 'Other';
export type LeaveDurationType = 'Full Day' | 'Half Day';
export type HalfDayPeriod = 'Morning' | 'Afternoon';

export type FieldType =
  | 'short_text'
  | 'long_text'
  | 'dropdown'
  | 'multi_select'
  | 'radio'
  | 'checkbox'
  | 'date'
  | 'url'
  | 'number';

export type SemanticWorkStatus = 'completed' | 'in_progress' | 'blocked';

export type SystemFieldRole =
  | 'summary'
  | 'category'
  | 'details'
  | 'status'
  | 'sprint'
  | 'ado_ref'
  | 'blocker'
  | 'notes'
  | 'custom';

export const FIELD_TYPE_LABELS: Record<FieldType, string> = {
  short_text: 'Short Text',
  long_text: 'Long Text',
  dropdown: 'Dropdown',
  multi_select: 'Multi-select',
  radio: 'Radio Button',
  checkbox: 'Checkbox',
  date: 'Date',
  url: 'URL',
  number: 'Number',
};

export const SPRINT_STATUSES: SprintStatus[] = [
  'Scheduled',
  'Active',
  'Paused',
  'Closed',
  'Archived',
];

export const HOLIDAY_TYPES: HolidayType[] = [
  'Public Holiday',
  'Company Holiday',
  'Project Holiday',
  'Optional Holiday',
];

export const LEAVE_TYPES: LeaveType[] = [
  'Annual Leave',
  'Sick Leave',
  'Personal Leave',
  'Casual Leave',
  'Unpaid Leave',
  'Other',
];

export interface UserRecord {
  userId: string;
  email: string;
  name: string;
  avatarUrl?: string;
  role: UserRole;
  status: AccountStatus;
  hasPassword?: boolean;
  lastLoginAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserCredentialRecord {
  userId: string;
  passwordHash: string;
  updatedAt: string;
}

export interface UserSessionRecord {
  tokenHash: string;
  userId: string;
  email: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
}

export interface Project {
  projectId: string;
  name: string;
  description: string;
  ownerUserId: string;
  createdBy: string;
  status: ProjectStatus;
  useProjectConfig: boolean;
  activeConfigVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectMembership {
  membershipId: string;
  projectId: string;
  userId: string;
  projectRole: ProjectRole;
  membershipStatus: AccountStatus;
  invitedBy: string;
  joinedAt: string;
  updatedAt: string;
}

export interface ProjectInvitation {
  invitationId: string;
  projectId: string;
  inviteeEmail: string;
  assignedProjectRole: ProjectRole;
  invitedBy: string;
  invitationStatus: InvitationStatus;
  expiresAt: string;
  createdAt: string;
  acceptedAt?: string;
  revokedBy?: string;
  revokedAt?: string;
}

export interface FieldValidationRule {
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  pattern?: string;
}

export interface WorkFieldDefinition {
  fieldId: string;
  label: string;
  fieldType: FieldType;
  systemRole: SystemFieldRole;
  required: boolean;
  placeholder: string;
  helpText: string;
  validation?: FieldValidationRule;
  displayOrder: number;
  active: boolean;
  archived: boolean;
  defaultValue?: string | string[] | boolean | number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkFieldOption {
  optionId: string;
  fieldId: string;
  label: string;
  value: string;
  semanticStatus?: SemanticWorkStatus;
  displayOrder: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkFieldConfigVersion {
  version: number;
  fields: WorkFieldDefinition[];
  options: WorkFieldOption[];
  createdBy: string;
  createdAt: string;
}

export interface ProjectConfigurationVersion {
  configId: string;
  projectId: string;
  version: number;
  configurationData: {
    fields: WorkFieldDefinition[];
    options: WorkFieldOption[];
  };
  createdBy: string;
  createdAt: string;
}

export interface SprintConfig {
  prefix: string;
  namingTemplate: string;
  startingNumber: number;
  fyStartMonth: number;
  fyStartDay: number;
  resetNumberingOnFyChange: boolean;
  autoGenerateEnabled: boolean;
}

export interface SprintPauseEvent {
  action: 'Paused' | 'Resumed';
  actorId: string;
  actorEmail: string;
  reason?: string;
  timestamp: string;
}

export interface SprintModification {
  modifiedAt: string;
  actorId: string;
  actorEmail: string;
  changes: Record<string, { from: unknown; to: unknown }>;
  reason?: string;
}

export interface Sprint {
  sprintId: string;
  projectId: string;
  name: string;
  objective: string;
  startDate: string; // YYYY-MM-DD (Monday for automated sprints)
  endDate: string; // YYYY-MM-DD (Friday for automated sprints)
  status: SprintStatus;
  sprintNumber?: number;
  financialYear?: string;
  isAutoGenerated?: boolean;
  configVersion?: number;
  closedAt?: string;
  pausedAt?: string;
  pausedBy?: string;
  pauseReason?: string;
  pauseHistory?: SprintPauseEvent[];
  modificationHistory?: SprintModification[];
  migratedFromManual?: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export type FieldValue = string | string[] | boolean | number;

export interface WorkEntry {
  workId: string;
  projectId: string;
  userId: string; // Work Owner User ID
  workDate: string; // YYYY-MM-DD in company timezone
  configVersion: number;
  configScope?: 'global' | 'project';
  fieldValues: Record<string, FieldValue>;
  // Normalized derived projections for fast indexing & reporting
  summary: string;
  category: string;
  status: string;
  semanticStatus: SemanticWorkStatus;
  sprintId?: string;
  adoReference?: string;
  relatedWorkId?: string;
  createdBy: string; // Actor email
  createdByUserId: string; // Authenticated creator userId
  createdByRole: UserRole | 'SYSTEM';
  isAdminAttributed?: boolean;
  historicalCorrectionReason?: string;
  isHolidayException?: boolean;
  holidayExceptionReason?: string;
  createdAt: string; // UTC ISO
  updatedAt: string; // UTC ISO
}

export interface SubmissionCorrection {
  correctedAt: string;
  actorId: string;
  actorEmail: string;
  action: 'Reopen' | 'Resubmit';
  reason: string;
}

export interface DailySubmission {
  submissionId: string;
  userId: string;
  workDate: string; // YYYY-MM-DD
  entryCount: number;
  status: 'Submitted' | 'Reopened';
  noWorkReason?: string;
  submittedBy: string;
  submittedAt: string; // UTC ISO
  reopenedBy?: string;
  reopenedAt?: string;
  reopenReason?: string;
  correctionHistory: SubmissionCorrection[];
}

export interface HolidayRecord {
  holidayId: string;
  name: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  description: string;
  holidayType: HolidayType;
  scope: HolidayScope;
  projectIds: string[];
  recurringAnnually?: boolean;
  createdBy: string;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface HolidayImportRowPreview {
  rowNumber: number;
  name: string;
  startDate: string;
  endDate: string;
  description: string;
  holidayType: HolidayType | string;
  scope: HolidayScope | string;
  applicableProject: string;
  resolvedProjectIds: string[];
  status: 'valid' | 'invalid' | 'duplicate' | 'overlap';
  errors: string[];
}

export interface HolidayImportRecord {
  importId: string;
  fileName: string;
  fileType: 'csv' | 'xlsx';
  totalRows: number;
  importedCount: number;
  skippedCount: number;
  actorId: string;
  actorEmail: string;
  importedHolidayIds: string[];
  createdAt: string;
}

export interface LeaveRecord {
  leaveId: string;
  userId: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  leaveType: LeaveType;
  durationType: LeaveDurationType;
  halfDayPeriod?: HalfDayPeriod;
  reason?: string;
  status: 'Recorded' | 'Cancelled';
  projectIds?: string[];
  isMaskedForPrivacy?: boolean;
  createdBy: string;
  createdByUserId: string;
  createdByRole: UserRole;
  createdAt: string;
  updatedAt: string;
}

export type ReportColumnId =
  | 'workDate'
  | 'project'
  | 'member'
  | 'summary'
  | 'details'
  | 'category'
  | 'status'
  | 'sprint'
  | 'adoReference'
  | 'createdBy'
  | 'createdAt'
  | 'updatedAt';

export interface ReportColumnPreference {
  columnId: ReportColumnId;
  visible: boolean;
  order: number;
  width?: number;
}

export interface ReportFilterPreferences {
  projectId?: string;
  sprintId?: string;
  userId?: string;
  semanticStatus?: SemanticWorkStatus | '';
  category?: string;
  startDate?: string;
  endDate?: string;
  search?: string;
}

export interface UserReportPreference {
  preferenceId: string;
  userId: string;
  roleAtSave: UserRole;
  columns: ReportColumnPreference[];
  defaultFilters?: ReportFilterPreferences;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
  pageSize?: number;
  updatedAt: string;
}

export interface SchedulerExecutionLog {
  runId: string;
  trigger: 'startup' | 'cron' | 'manual' | 'test';
  executedAt: string;
  businessDate: string;
  timezone: string;
  closedSprintIds: string[];
  createdSprintIds: string[];
  activatedSprintIds: string[];
  recoveredCount: number;
  errorCount: number;
  errors: string[];
  durationMs: number;
}

export interface SprintMigrationItem {
  sprintId: string;
  projectId: string;
  name: string;
  startDate: string;
  endDate: string;
  status: SprintStatus;
  linkedWorkCount: number;
  note: string;
}

export interface SprintMigrationReport {
  migrationId: string;
  executedAt: string;
  totalInspected: number;
  preservedManualSprints: number;
  preservedWorkLinks: number;
  unmappedNotesCount: number;
  items: SprintMigrationItem[];
  unambiguousAutoLinkedCount: number;
}

export interface AuditLogEntry {
  auditId: string;
  actorId: string;
  actorEmail: string;
  actorRole: UserRole | 'SYSTEM';
  action: string;
  entityType:
    | 'Auth'
    | 'User'
    | 'Project'
    | 'ProjectMembership'
    | 'ProjectInvitation'
    | 'ProjectConfig'
    | 'WorkEntry'
    | 'DailySubmission'
    | 'Sprint'
    | 'SprintMigration'
    | 'Scheduler'
    | 'Holiday'
    | 'HolidayImport'
    | 'Leave'
    | 'ReportPreference'
    | 'WorkFieldConfig'
    | 'SystemSettings'
    | 'WeeklySummary'
    | 'SheetsSync';
  entityId: string;
  projectId?: string;
  previousValue?: unknown;
  newValue?: unknown;
  timestamp: string; // UTC ISO
}

export interface SystemSettings {
  companyName: string;
  timezone: string; // default Asia/Kolkata
  workingDays: number[]; // [1,2,3,4,5]
  allowedDomains: string[];
  blockPersonalDomains: boolean;
  allowMemberEntryDeletion: boolean;
  minNoWorkReasonLength: number;
  activeConfigVersion: number;
  calendarConfigVersion?: number;
  memberMaxBackdateDays?: number;
  allowAdminHistoricalCorrection?: boolean;
  allowProjectAdminHolidays?: boolean;
  sprintConfig?: SprintConfig;
  authMode?: AuthMode;
  requireAdminPassword?: boolean;
  linkedSpreadsheetId?: string;
  linkedSpreadsheetUrl?: string;
  lastSheetsSyncAt?: string;
}

export interface StoreData {
  users: UserRecord[];
  credentials?: Record<string, UserCredentialRecord>;
  sessions?: UserSessionRecord[];
  counters?: Record<string, number>;
  projects: Project[];
  projectMemberships: ProjectMembership[];
  projectInvitations: ProjectInvitation[];
  projectConfigurationVersions: ProjectConfigurationVersion[];
  workEntries: WorkEntry[];
  dailySubmissions: DailySubmission[];
  sprints: Sprint[];
  holidays: HolidayRecord[];
  holidayImports: HolidayImportRecord[];
  leaves: LeaveRecord[];
  reportPreferences: UserReportPreference[];
  schedulerRuns: SchedulerExecutionLog[];
  sprintMigrations: SprintMigrationReport[];
  workFieldDefinitions: WorkFieldDefinition[];
  workFieldOptions: WorkFieldOption[];
  workFieldConfigurationVersions: WorkFieldConfigVersion[];
  auditLogs: AuditLogEntry[];
  systemSettings: SystemSettings;
}

export interface TeamDailyOverviewRow {
  userId: string;
  name: string;
  role: UserRole;
  status: AccountStatus;
  entriesTodayCount: number;
  submissionStatusToday: 'Submitted' | 'Reopened' | 'Pending';
  dayClassification:
    | 'work_recorded'
    | 'no_work_recorded'
    | 'holiday'
    | 'leave'
    | 'non_working_day';
  dayLabel: string;
  recentSummariesToday: Array<{
    workId: string;
    projectId: string;
    summary: string;
    category: string;
    status: string;
    semanticStatus: SemanticWorkStatus;
    sprintId?: string;
    adoReference?: string;
    isAdminAttributed?: boolean;
    createdBy?: string;
  }>;
}

export interface SprintOverviewSummary extends Sprint {
  totalEntries: number;
  completedCount: number;
  inProgressCount: number;
  blockedCount: number;
  categoryBreakdown: Array<{ category: string; count: number }>;
  memberContributions: Array<{ userId: string; name: string; count: number }>;
  adoReferences: string[];
}

export interface ProjectSummary extends Project {
  ownerName: string;
  adminCount: number;
  memberCount: number;
  totalEntries: number;
  completedEntries: number;
  inProgressEntries: number;
  blockedEntries: number;
  callerProjectRole: ProjectRole | null;
  canManage: boolean;
}
