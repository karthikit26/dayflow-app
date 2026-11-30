import fs from 'node:fs';
import path from 'node:path';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import {
  DEFAULT_SPRINT_CONFIG,
  normalizeSprintStatusValue,
} from '../shared/workCalendar';
import type {
  AuditLogEntry,
  DailySubmission,
  HolidayImportRecord,
  HolidayRecord,
  LeaveRecord,
  Project,
  ProjectConfigurationVersion,
  ProjectInvitation,
  ProjectMembership,
  SchedulerExecutionLog,
  Sprint,
  SprintMigrationItem,
  SprintMigrationReport,
  StoreData,
  SystemSettings,
  UserCredentialRecord,
  UserRecord,
  UserReportPreference,
  UserSessionRecord,
  WorkEntry,
  WorkFieldConfigVersion,
  WorkFieldDefinition,
  WorkFieldOption,
} from '../src/types';

export interface IDataRepository {
  read(): Promise<StoreData>;
  mutate<T>(fn: (draft: StoreData) => Promise<T> | T): Promise<T>;
  backendName?: 'firestore' | 'local_file' | 'memory';
}

const DEFAULT_SETTINGS: SystemSettings = {
  companyName: 'DayFlow',
  timezone: 'Asia/Kolkata',
  workingDays: [1, 2, 3, 4, 5],
  allowedDomains: [],
  blockPersonalDomains: true,
  allowMemberEntryDeletion: true,
  minNoWorkReasonLength: 10,
  activeConfigVersion: 1,
  calendarConfigVersion: 1,
  memberMaxBackdateDays: 14,
  allowAdminHistoricalCorrection: true,
  allowProjectAdminHolidays: true,
  sprintConfig: structuredClone(DEFAULT_SPRINT_CONFIG),
  authMode: 'email_only',
  requireAdminPassword: true,
};

export function createDefaultFields(nowIso: string): WorkFieldDefinition[] {
  return [
    {
      fieldId: 'fld_summary',
      label: 'Work Summary',
      fieldType: 'long_text',
      systemRole: 'summary',
      required: true,
      placeholder: 'Concise summary of the task or deliverable worked on...',
      helpText: 'Used in daily records and consolidated weekly team updates.',
      validation: { minLength: 4, maxLength: 600 },
      displayOrder: 1,
      active: true,
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      fieldId: 'fld_category',
      label: 'Work Category',
      fieldType: 'dropdown',
      systemRole: 'category',
      required: true,
      placeholder: 'Select category',
      helpText: 'Primary classification for this work activity.',
      displayOrder: 2,
      active: true,
      archived: false,
      defaultValue: 'Development',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      fieldId: 'fld_details',
      label: 'Description / Details',
      fieldType: 'long_text',
      systemRole: 'details',
      required: false,
      placeholder: 'Optional implementation notes, outcomes, or links...',
      helpText: 'Provide supporting details if helpful for sprint review.',
      validation: { maxLength: 2000 },
      displayOrder: 3,
      active: true,
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      fieldId: 'fld_status',
      label: 'Work Status',
      fieldType: 'dropdown',
      systemRole: 'status',
      required: true,
      placeholder: 'Select status',
      helpText: 'Honest status used by sprint visibility and weekly summaries.',
      displayOrder: 4,
      active: true,
      archived: false,
      defaultValue: 'Completed',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      fieldId: 'fld_sprint',
      label: 'Sprint',
      fieldType: 'dropdown',
      systemRole: 'sprint',
      required: false,
      placeholder: 'Associate with an active or scheduled sprint (optional)',
      helpText: 'Links this work entry to lightweight sprint tracking.',
      displayOrder: 5,
      active: true,
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      fieldId: 'fld_ado',
      label: 'Azure DevOps Work Item / Link',
      fieldType: 'short_text',
      systemRole: 'ado_ref',
      required: false,
      placeholder: 'e.g. ADO-1428 or https://dev.azure.com/org/project/_workitems/edit/1428',
      helpText: 'Optional reference to Azure DevOps ticket ID or URL.',
      validation: { maxLength: 500 },
      displayOrder: 6,
      active: true,
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      fieldId: 'fld_blocker',
      label: 'Blocker / Impediment',
      fieldType: 'short_text',
      systemRole: 'blocker',
      required: false,
      placeholder: 'Mention dependencies or blockers if status is Blocked...',
      helpText: 'Visible to Admins in Daily Team Overview.',
      validation: { maxLength: 400 },
      displayOrder: 7,
      active: true,
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      fieldId: 'fld_notes',
      label: 'Notes / Follow-up',
      fieldType: 'long_text',
      systemRole: 'notes',
      required: false,
      placeholder: 'Additional context or review notes...',
      helpText: 'Helpful context for team progress tracking.',
      validation: { maxLength: 1000 },
      displayOrder: 8,
      active: true,
      archived: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
}

export function createDefaultOptions(nowIso: string): WorkFieldOption[] {
  const categories = [
    'Development',
    'Bug Fix',
    'Testing / QA',
    'Code Review',
    'Design / Architecture',
    'DevOps / Release',
    'Documentation',
    'Meeting / Collaboration',
    'Support',
  ];

  const categoryOptions: WorkFieldOption[] = categories.map((label, idx) => ({
    optionId: `opt_cat_${idx + 1}`,
    fieldId: 'fld_category',
    label,
    value: label,
    displayOrder: idx + 1,
    active: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  }));

  const statusOptions: WorkFieldOption[] = [
    {
      optionId: 'opt_st_1',
      fieldId: 'fld_status',
      label: 'Completed',
      value: 'Completed',
      semanticStatus: 'completed',
      displayOrder: 1,
      active: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      optionId: 'opt_st_2',
      fieldId: 'fld_status',
      label: 'In Progress',
      value: 'In Progress',
      semanticStatus: 'in_progress',
      displayOrder: 2,
      active: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      optionId: 'opt_st_3',
      fieldId: 'fld_status',
      label: 'Blocked',
      value: 'Blocked',
      semanticStatus: 'blocked',
      displayOrder: 3,
      active: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      optionId: 'opt_st_4',
      fieldId: 'fld_status',
      label: 'In Review',
      value: 'In Review',
      semanticStatus: 'in_progress',
      displayOrder: 4,
      active: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];

  return [...categoryOptions, ...statusOptions];
}

export function createInitialStore(): StoreData {
  const nowIso = new Date().toISOString();
  const fields = createDefaultFields(nowIso);
  const options = createDefaultOptions(nowIso);
  const initialVersion: WorkFieldConfigVersion = {
    version: 1,
    fields: structuredClone(fields),
    options: structuredClone(options),
    createdBy: 'SYSTEM',
    createdAt: nowIso,
  };

  return {
    users: [],
    credentials: {},
    sessions: [],
    counters: {},
    projects: [],
    projectMemberships: [],
    projectInvitations: [],
    projectConfigurationVersions: [],
    workEntries: [],
    dailySubmissions: [],
    sprints: [],
    holidays: [],
    holidayImports: [],
    leaves: [],
    reportPreferences: [],
    schedulerRuns: [],
    sprintMigrations: [],
    workFieldDefinitions: fields,
    workFieldOptions: options,
    workFieldConfigurationVersions: [initialVersion],
    auditLogs: [],
    systemSettings: structuredClone(DEFAULT_SETTINGS),
  };
}

/**
 * Monotonic, collision-free ID allocator.
 * Never reuses IDs after deletions.
 */
export function nextEntityId(
  draft: StoreData,
  counterKey: string,
  prefix: string,
  existingIds: string[],
  padLength = 4
): string {
  if (!draft.counters) draft.counters = {};
  let maxExisting = draft.counters[counterKey] || 0;
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escaped}-(\\d+)$`);
  for (const id of existingIds) {
    const match = re.exec(id);
    if (match) {
      const n = Number.parseInt(match[1], 10);
      if (!Number.isNaN(n) && n > maxExisting) {
        maxExisting = n;
      }
    }
  }
  const next = maxExisting + 1;
  draft.counters[counterKey] = next;
  return `${prefix}-${String(next).padStart(padLength, '0')}`;
}

export function normalizeStore(parsed: Partial<StoreData>): StoreData {
  const base = createInitialStore();
  const rawSettings = parsed.systemSettings || ({} as Partial<SystemSettings>);
  return {
    users: Array.isArray(parsed.users) ? parsed.users : [],
    credentials:
      parsed.credentials && typeof parsed.credentials === 'object'
        ? parsed.credentials
        : {},
    sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
    counters:
      parsed.counters && typeof parsed.counters === 'object'
        ? parsed.counters
        : {},
    projects: Array.isArray(parsed.projects) ? parsed.projects : [],
    projectMemberships: Array.isArray(parsed.projectMemberships)
      ? parsed.projectMemberships
      : [],
    projectInvitations: Array.isArray(parsed.projectInvitations)
      ? parsed.projectInvitations
      : [],
    projectConfigurationVersions: Array.isArray(
      parsed.projectConfigurationVersions
    )
      ? parsed.projectConfigurationVersions
      : [],
    workEntries: Array.isArray(parsed.workEntries) ? parsed.workEntries : [],
    dailySubmissions: Array.isArray(parsed.dailySubmissions)
      ? parsed.dailySubmissions
      : [],
    sprints: Array.isArray(parsed.sprints)
      ? parsed.sprints.map((s) => ({
          ...s,
          status: normalizeSprintStatusValue(String(s.status)),
        }))
      : [],
    holidays: Array.isArray(parsed.holidays) ? parsed.holidays : [],
    holidayImports: Array.isArray(parsed.holidayImports)
      ? parsed.holidayImports
      : [],
    leaves: Array.isArray(parsed.leaves) ? parsed.leaves : [],
    reportPreferences: Array.isArray(parsed.reportPreferences)
      ? parsed.reportPreferences
      : [],
    schedulerRuns: Array.isArray(parsed.schedulerRuns)
      ? parsed.schedulerRuns
      : [],
    sprintMigrations: Array.isArray(parsed.sprintMigrations)
      ? parsed.sprintMigrations
      : [],
    workFieldDefinitions:
      Array.isArray(parsed.workFieldDefinitions) &&
      parsed.workFieldDefinitions.length > 0
        ? parsed.workFieldDefinitions
        : base.workFieldDefinitions,
    workFieldOptions:
      Array.isArray(parsed.workFieldOptions) && parsed.workFieldOptions.length > 0
        ? parsed.workFieldOptions
        : base.workFieldOptions,
    workFieldConfigurationVersions:
      Array.isArray(parsed.workFieldConfigurationVersions) &&
      parsed.workFieldConfigurationVersions.length > 0
        ? parsed.workFieldConfigurationVersions
        : base.workFieldConfigurationVersions,
    auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [],
    systemSettings: {
      ...base.systemSettings,
      ...rawSettings,
      sprintConfig: {
        ...DEFAULT_SPRINT_CONFIG,
        ...(rawSettings.sprintConfig || {}),
      },
      workingDays: [1, 2, 3, 4, 5],
    },
  };
}

export function performHistoricalSprintMigration(
  store: StoreData,
  actorEmail = 'SYSTEM'
): SprintMigrationReport {
  const nowIso = new Date().toISOString();
  const items: SprintMigrationItem[] = [];
  let preservedManualSprints = 0;
  let preservedWorkLinks = 0;
  let unmappedNotesCount = 0;
  let unambiguousAutoLinkedCount = 0;

  for (const s of store.sprints) {
    const normalized = normalizeSprintStatusValue(String(s.status));
    if (s.status !== normalized) {
      s.status = normalized;
    }
    if (!s.isAutoGenerated) {
      s.migratedFromManual = true;
      preservedManualSprints += 1;
    }
    const linkedCount = store.workEntries.filter(
      (w) => w.sprintId === s.sprintId && w.projectId === s.projectId
    ).length;
    preservedWorkLinks += linkedCount;

    items.push({
      sprintId: s.sprintId,
      projectId: s.projectId,
      name: s.name,
      startDate: s.startDate,
      endDate: s.endDate,
      status: s.status,
      linkedWorkCount: linkedCount,
      note: s.isAutoGenerated
        ? 'Automated Mon-Fri sprint preserved.'
        : 'Manual historical sprint ID and associations preserved.',
    });
  }

  // Only map unlinked work entries if there is exactly ONE matching manual sprint covering workDate
  const manualSprints = store.sprints.filter(
    (s) => !s.isAutoGenerated && s.status !== 'Archived'
  );
  for (const w of store.workEntries) {
    if (w.sprintId) continue;
    const candidates = manualSprints.filter(
      (s) =>
        s.projectId === w.projectId &&
        w.workDate >= s.startDate &&
        w.workDate <= s.endDate
    );
    if (candidates.length === 1) {
      w.sprintId = candidates[0].sprintId;
      unambiguousAutoLinkedCount += 1;
    } else if (candidates.length > 1) {
      unmappedNotesCount += 1;
    }
  }

  const report: SprintMigrationReport = {
    migrationId: nextEntityId(
      store,
      'sprint_migration',
      'SMIG',
      store.sprintMigrations.map((m) => m.migrationId)
    ),
    executedAt: nowIso,
    totalInspected: store.sprints.length,
    preservedManualSprints,
    preservedWorkLinks,
    unmappedNotesCount,
    items,
    unambiguousAutoLinkedCount,
  };

  store.sprintMigrations.unshift(report);
  if (store.sprintMigrations.length > 50) {
    store.sprintMigrations.length = 50;
  }

  store.auditLogs.unshift({
    auditId: `AUD-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    actorId: 'SYSTEM',
    actorEmail,
    actorRole: 'SYSTEM',
    action: 'HISTORICAL_SPRINT_MIGRATION',
    entityType: 'SprintMigration',
    entityId: report.migrationId,
    newValue: {
      totalInspected: report.totalInspected,
      preservedManualSprints: report.preservedManualSprints,
      preservedWorkLinks: report.preservedWorkLinks,
      unambiguousAutoLinkedCount: report.unambiguousAutoLinkedCount,
      unmappedNotesCount: report.unmappedNotesCount,
    },
    timestamp: nowIso,
  });

  return report;
}

export function migrateLegacyStore(store: StoreData): boolean {
  let changed = false;
  const nowIso = new Date().toISOString();

  if (store.systemSettings.companyName === 'WorkLedger') {
    store.systemSettings.companyName = 'DayFlow';
    changed = true;
  }

  if (!store.systemSettings.sprintConfig) {
    store.systemSettings.sprintConfig = structuredClone(DEFAULT_SPRINT_CONFIG);
    changed = true;
  }
  if (store.systemSettings.memberMaxBackdateDays === undefined) {
    store.systemSettings.memberMaxBackdateDays = 14;
    changed = true;
  }
  if (store.systemSettings.allowAdminHistoricalCorrection === undefined) {
    store.systemSettings.allowAdminHistoricalCorrection = true;
    changed = true;
  }
  if (store.systemSettings.allowProjectAdminHolidays === undefined) {
    store.systemSettings.allowProjectAdminHolidays = true;
    changed = true;
  }
  if (store.systemSettings.calendarConfigVersion === undefined) {
    store.systemSettings.calendarConfigVersion = 1;
    changed = true;
  }

  if (!store.credentials) {
    store.credentials = {};
    changed = true;
  }
  if (!store.sessions) {
    store.sessions = [];
    changed = true;
  }
  if (!store.counters) {
    store.counters = {};
    changed = true;
  }

  // Promote earliest active ADMIN to SUPER_ADMIN if upgrading from v3 where only ADMIN existed
  const hasSuperAdmin = store.users.some((u) => u.role === 'SUPER_ADMIN');
  if (!hasSuperAdmin && store.users.length > 0) {
    const firstAdmin =
      store.users.find((u) => u.role === 'ADMIN' && u.status === 'Active') ||
      store.users[0];
    if (firstAdmin) {
      firstAdmin.role = 'SUPER_ADMIN';
      firstAdmin.updatedAt = nowIso;
      changed = true;
    }
  }

  // Backfill createdByUserId / createdByRole / isAdminAttributed on legacy WorkEntries
  const usersByEmail = new Map(
    store.users.map((u) => [u.email.toLowerCase(), u])
  );
  const usersById = new Map(store.users.map((u) => [u.userId, u]));
  for (const w of store.workEntries) {
    if (!w.createdByUserId || !w.createdByRole) {
      const creatorByEmail = w.createdBy
        ? usersByEmail.get(w.createdBy.toLowerCase())
        : undefined;
      const owner = usersById.get(w.userId);
      const resolved = creatorByEmail || owner;
      w.createdByUserId = resolved ? resolved.userId : w.userId || 'SYSTEM';
      w.createdByRole = resolved ? resolved.role : 'MEMBER';
      w.isAdminAttributed = Boolean(
        w.createdByUserId && w.userId && w.createdByUserId !== w.userId
      );
      changed = true;
    }
  }

  // Ensure any pre-existing sprints or work entries from v3 have a valid projectId
  const needsDefaultProject =
    store.projects.length === 0 &&
    (store.workEntries.length > 0 || store.sprints.length > 0);

  if (needsDefaultProject) {
    const owner =
      store.users.find((u) => u.role === 'SUPER_ADMIN') ||
      store.users.find((u) => u.role === 'ADMIN') ||
      store.users[0];

    const defaultProject: Project = {
      projectId: 'PRJ-001',
      name: `${store.systemSettings.companyName || 'Core'} Workspace`,
      description: 'Default workspace project migrated from initial records.',
      ownerUserId: owner ? owner.userId : 'SYSTEM',
      createdBy: owner ? owner.email : 'SYSTEM',
      status: 'Active',
      useProjectConfig: false,
      activeConfigVersion: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    store.projects.push(defaultProject);

    const cfg: ProjectConfigurationVersion = {
      configId: 'PCFG-0001',
      projectId: defaultProject.projectId,
      version: 1,
      configurationData: {
        fields: structuredClone(store.workFieldDefinitions),
        options: structuredClone(store.workFieldOptions),
      },
      createdBy: defaultProject.createdBy,
      createdAt: nowIso,
    };
    store.projectConfigurationVersions.push(cfg);

    for (const u of store.users) {
      const m: ProjectMembership = {
        membershipId: nextEntityId(
          store,
          'membership',
          'PMB',
          store.projectMemberships.map((x) => x.membershipId)
        ),
        projectId: defaultProject.projectId,
        userId: u.userId,
        projectRole:
          u.role === 'SUPER_ADMIN' || u.role === 'ADMIN'
            ? 'PROJECT_ADMIN'
            : 'PROJECT_MEMBER',
        membershipStatus: u.status,
        invitedBy: defaultProject.createdBy,
        joinedAt: u.createdAt || nowIso,
        updatedAt: nowIso,
      };
      store.projectMemberships.push(m);
    }

    for (const s of store.sprints) {
      if (!s.projectId) {
        s.projectId = defaultProject.projectId;
      }
    }
    for (const w of store.workEntries) {
      if (!w.projectId) {
        w.projectId = defaultProject.projectId;
      }
    }
    changed = true;
  }

  // One-time historical sprint migration check when unmigrated manual sprints exist
  const hasUnmigratedManualSprints = store.sprints.some(
    (s) => !s.isAutoGenerated && s.migratedFromManual === undefined
  );
  if (hasUnmigratedManualSprints) {
    performHistoricalSprintMigration(store, 'SYSTEM');
    changed = true;
  }

  return changed;
}

export class SerializedStoreRepository implements IDataRepository {
  readonly backendName = 'local_file' as const;
  private readonly filePath: string;
  private queue: Promise<unknown> = Promise.resolve();
  private cached: StoreData | null = null;

  constructor(filePath?: string) {
    this.filePath =
      filePath || path.resolve(process.cwd(), '.data', 'dayflow-store.json');
  }

  private async ensureLoaded(): Promise<StoreData> {
    if (this.cached) return this.cached;

    const dir = path.dirname(this.filePath);
    await fs.promises.mkdir(dir, { recursive: true });
    try {
      const raw = await fs.promises.readFile(this.filePath, 'utf8');
      this.cached = normalizeStore(JSON.parse(raw) as Partial<StoreData>);
      if (migrateLegacyStore(this.cached)) {
        await this.persist(this.cached);
      }
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        const legacyPath = path.resolve(
          process.cwd(),
          '.data',
          'workledger-v3-store.json'
        );
        if (this.filePath !== legacyPath && fs.existsSync(legacyPath)) {
          const legacyRaw = await fs.promises.readFile(legacyPath, 'utf8');
          this.cached = normalizeStore(JSON.parse(legacyRaw) as Partial<StoreData>);
          migrateLegacyStore(this.cached);
          await this.persist(this.cached);
        } else {
          this.cached = createInitialStore();
          await this.persist(this.cached);
        }
      } else {
        throw err;
      }
    }
    return this.cached;
  }

  private async persist(data: StoreData): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    await fs.promises.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    await fs.promises.rename(tmpPath, this.filePath);
  }

  async read(): Promise<StoreData> {
    const run = this.queue.then(async () => {
      const data = await this.ensureLoaded();
      return structuredClone(data);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async mutate<T>(fn: (draft: StoreData) => Promise<T> | T): Promise<T> {
    const run = this.queue.then(async () => {
      const current = await this.ensureLoaded();
      const draft = structuredClone(current);
      const result = await fn(draft);
      this.cached = draft;
      await this.persist(draft);
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

export class InMemoryStoreRepository implements IDataRepository {
  readonly backendName = 'memory' as const;
  private queue: Promise<unknown> = Promise.resolve();
  private data: StoreData;

  constructor(initial?: StoreData) {
    this.data = initial ? normalizeStore(initial) : createInitialStore();
    migrateLegacyStore(this.data);
  }

  async read(): Promise<StoreData> {
    const run = this.queue.then(() => structuredClone(this.data));
    this.queue = run.catch(() => undefined);
    return run;
  }

  async mutate<T>(fn: (draft: StoreData) => Promise<T> | T): Promise<T> {
    const run = this.queue.then(async () => {
      const draft = structuredClone(this.data);
      const result = await fn(draft);
      this.data = draft;
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

interface FirebaseConfigFile {
  projectId: string;
  firestoreDatabaseId?: string;
}

function stripUndefinedDeep<T>(val: T): T {
  if (Array.isArray(val)) {
    return val.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return val;
}

function getAdminFirestore(): Firestore {
  const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  const raw = fs.readFileSync(cfgPath, 'utf8');
  const cfg = JSON.parse(raw) as FirebaseConfigFile;
  if (!cfg.projectId || cfg.projectId === 'remixed-project-id') {
    throw new Error('Firebase projectId is missing or unconfigured.');
  }
  const app =
    getApps().length > 0 ? getApp() : initializeApp({ projectId: cfg.projectId });
  const dbId = cfg.firestoreDatabaseId;
  if (dbId && dbId !== '(default)' && dbId !== 'remixed-firestore-database-id') {
    return getFirestore(app, dbId);
  }
  return getFirestore(app);
}

/**
 * Firestore-backed repository storing each entity collection independently so
 * documents stay small (<1MB) and survive container restarts / Cloud Run deploys.
 */
export class FirestoreStoreRepository implements IDataRepository {
  readonly backendName = 'firestore' as const;
  private readonly db: Firestore;
  private queue: Promise<unknown> = Promise.resolve();
  private cached: StoreData | null = null;
  private lastSyncAt = 0;
  private readonly syncTtlMs = 2500;

  constructor(db?: Firestore) {
    this.db = db || getAdminFirestore();
  }

  async probe(): Promise<boolean> {
    try {
      await this.db.collection('systemSettings').doc('global').get();
      return true;
    } catch {
      return false;
    }
  }

  private async loadFromFirestore(): Promise<StoreData> {
    const [
      settingsDoc,
      countersDoc,
      usersSnap,
      credsSnap,
      sessionsSnap,
      projectsSnap,
      membershipsSnap,
      invitationsSnap,
      projConfigsSnap,
      entriesSnap,
      submissionsSnap,
      sprintsSnap,
      holidaysSnap,
      holidayImportsSnap,
      leavesSnap,
      reportPrefsSnap,
      schedulerRunsSnap,
      sprintMigrationsSnap,
      fieldsSnap,
      optionsSnap,
      fieldVersionsSnap,
      auditsSnap,
    ] = await Promise.all([
      this.db.collection('systemSettings').doc('global').get(),
      this.db.collection('systemSettings').doc('counters').get(),
      this.db.collection('users').get(),
      this.db.collection('credentials').get(),
      this.db.collection('sessions').get(),
      this.db.collection('projects').get(),
      this.db.collection('projectMemberships').get(),
      this.db.collection('projectInvitations').get(),
      this.db.collection('projectConfigurationVersions').get(),
      this.db.collection('workEntries').get(),
      this.db.collection('dailySubmissions').get(),
      this.db.collection('sprints').get(),
      this.db.collection('holidays').get(),
      this.db.collection('holidayImports').get(),
      this.db.collection('leaves').get(),
      this.db.collection('reportPreferences').get(),
      this.db.collection('schedulerRuns').get(),
      this.db.collection('sprintMigrations').get(),
      this.db.collection('workFieldDefinitions').get(),
      this.db.collection('workFieldOptions').get(),
      this.db.collection('workFieldConfigurationVersions').get(),
      this.db.collection('auditLogs').get(),
    ]);

    if (!settingsDoc.exists && usersSnap.empty && projectsSnap.empty) {
      let initial = createInitialStore();
      const candidatePaths = [
        path.resolve(process.cwd(), '.data', 'dayflow-store.json'),
        path.resolve(process.cwd(), '.data', 'workledger-v3-store.json'),
      ];
      for (const candidate of candidatePaths) {
        if (fs.existsSync(candidate)) {
          try {
            const raw = await fs.promises.readFile(candidate, 'utf8');
            initial = normalizeStore(JSON.parse(raw) as Partial<StoreData>);
            migrateLegacyStore(initial);
            break;
          } catch {
            // ignore corrupted local file
          }
        }
      }
      await this.commitDiff(null, initial);
      this.cached = initial;
      this.lastSyncAt = Date.now();
      return initial;
    }

    const credentials: Record<string, UserCredentialRecord> = {};
    for (const d of credsSnap.docs) {
      const rec = d.data() as UserCredentialRecord;
      credentials[d.id] = rec;
    }

    const nowIso = new Date().toISOString();
    const sessions = sessionsSnap.docs
      .map((d) => d.data() as UserSessionRecord)
      .filter((s) => s.expiresAt > nowIso);

    const parsed: Partial<StoreData> = {
      systemSettings: settingsDoc.exists
        ? (settingsDoc.data() as SystemSettings)
        : structuredClone(DEFAULT_SETTINGS),
      counters: countersDoc.exists
        ? (countersDoc.data() as Record<string, number>)
        : {},
      users: usersSnap.docs.map((d) => d.data() as UserRecord),
      credentials,
      sessions,
      projects: projectsSnap.docs
        .map((d) => d.data() as Project)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      projectMemberships: membershipsSnap.docs.map(
        (d) => d.data() as ProjectMembership
      ),
      projectInvitations: invitationsSnap.docs
        .map((d) => d.data() as ProjectInvitation)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      projectConfigurationVersions: projConfigsSnap.docs.map(
        (d) => d.data() as ProjectConfigurationVersion
      ),
      workEntries: entriesSnap.docs
        .map((d) => d.data() as WorkEntry)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      dailySubmissions: submissionsSnap.docs
        .map((d) => d.data() as DailySubmission)
        .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt)),
      sprints: sprintsSnap.docs
        .map((d) => d.data() as Sprint)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      holidays: holidaysSnap.docs
        .map((d) => d.data() as HolidayRecord)
        .sort((a, b) => a.startDate.localeCompare(b.startDate)),
      holidayImports: holidayImportsSnap.docs
        .map((d) => d.data() as HolidayImportRecord)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      leaves: leavesSnap.docs
        .map((d) => d.data() as LeaveRecord)
        .sort((a, b) => b.startDate.localeCompare(a.startDate)),
      reportPreferences: reportPrefsSnap.docs.map(
        (d) => d.data() as UserReportPreference
      ),
      schedulerRuns: schedulerRunsSnap.docs
        .map((d) => d.data() as SchedulerExecutionLog)
        .sort((a, b) => b.executedAt.localeCompare(a.executedAt)),
      sprintMigrations: sprintMigrationsSnap.docs
        .map((d) => d.data() as SprintMigrationReport)
        .sort((a, b) => b.executedAt.localeCompare(a.executedAt)),
      workFieldDefinitions: fieldsSnap.docs
        .map((d) => d.data() as WorkFieldDefinition)
        .sort((a, b) => a.displayOrder - b.displayOrder),
      workFieldOptions: optionsSnap.docs
        .map((d) => d.data() as WorkFieldOption)
        .sort((a, b) => a.displayOrder - b.displayOrder),
      workFieldConfigurationVersions: fieldVersionsSnap.docs
        .map((d) => d.data() as WorkFieldConfigVersion)
        .sort((a, b) => a.version - b.version),
      auditLogs: auditsSnap.docs
        .map((d) => d.data() as AuditLogEntry)
        .sort((a, b) => b.timestamp.localeCompare(a.timestamp)),
    };

    const normalized = normalizeStore(parsed);
    const snapshotBefore = structuredClone(normalized);
    if (migrateLegacyStore(normalized)) {
      await this.commitDiff(snapshotBefore, normalized);
    }
    this.cached = normalized;
    this.lastSyncAt = Date.now();
    return normalized;
  }

  private async commitDiff(
    prev: StoreData | null,
    next: StoreData
  ): Promise<void> {
    type Op =
      | { type: 'set'; col: string; id: string; data: unknown }
      | { type: 'delete'; col: string; id: string };
    const ops: Op[] = [];

    const diffRecordMap = <T>(
      col: string,
      prevItems: Array<{ id: string; val: T }>,
      nextItems: Array<{ id: string; val: T }>
    ) => {
      const prevMap = new Map(prevItems.map((i) => [i.id, JSON.stringify(i.val)]));
      const nextIds = new Set<string>();
      for (const item of nextItems) {
        nextIds.add(item.id);
        const serialized = JSON.stringify(item.val);
        if (prevMap.get(item.id) !== serialized) {
          ops.push({ type: 'set', col, id: item.id, data: stripUndefinedDeep(item.val) });
        }
      }
      for (const item of prevItems) {
        if (!nextIds.has(item.id)) {
          ops.push({ type: 'delete', col, id: item.id });
        }
      }
    };

    if (!prev || JSON.stringify(prev.systemSettings) !== JSON.stringify(next.systemSettings)) {
      ops.push({
        type: 'set',
        col: 'systemSettings',
        id: 'global',
        data: stripUndefinedDeep(next.systemSettings),
      });
    }
    if (!prev || JSON.stringify(prev.counters || {}) !== JSON.stringify(next.counters || {})) {
      ops.push({
        type: 'set',
        col: 'systemSettings',
        id: 'counters',
        data: stripUndefinedDeep(next.counters || {}),
      });
    }

    diffRecordMap(
      'users',
      (prev?.users || []).map((u) => ({ id: u.userId, val: u })),
      next.users.map((u) => ({ id: u.userId, val: u }))
    );
    diffRecordMap(
      'credentials',
      Object.entries(prev?.credentials || {}).map(([id, val]) => ({ id, val })),
      Object.entries(next.credentials || {}).map(([id, val]) => ({ id, val }))
    );
    diffRecordMap(
      'sessions',
      (prev?.sessions || []).map((s) => ({ id: s.tokenHash, val: s })),
      (next.sessions || []).map((s) => ({ id: s.tokenHash, val: s }))
    );
    diffRecordMap(
      'projects',
      (prev?.projects || []).map((p) => ({ id: p.projectId, val: p })),
      next.projects.map((p) => ({ id: p.projectId, val: p }))
    );
    diffRecordMap(
      'projectMemberships',
      (prev?.projectMemberships || []).map((m) => ({ id: m.membershipId, val: m })),
      next.projectMemberships.map((m) => ({ id: m.membershipId, val: m }))
    );
    diffRecordMap(
      'projectInvitations',
      (prev?.projectInvitations || []).map((i) => ({ id: i.invitationId, val: i })),
      next.projectInvitations.map((i) => ({ id: i.invitationId, val: i }))
    );
    diffRecordMap(
      'projectConfigurationVersions',
      (prev?.projectConfigurationVersions || []).map((c) => ({ id: c.configId, val: c })),
      next.projectConfigurationVersions.map((c) => ({ id: c.configId, val: c }))
    );
    diffRecordMap(
      'workEntries',
      (prev?.workEntries || []).map((w) => ({ id: w.workId, val: w })),
      next.workEntries.map((w) => ({ id: w.workId, val: w }))
    );
    diffRecordMap(
      'dailySubmissions',
      (prev?.dailySubmissions || []).map((s) => ({ id: s.submissionId, val: s })),
      next.dailySubmissions.map((s) => ({ id: s.submissionId, val: s }))
    );
    diffRecordMap(
      'sprints',
      (prev?.sprints || []).map((s) => ({ id: s.sprintId, val: s })),
      next.sprints.map((s) => ({ id: s.sprintId, val: s }))
    );
    diffRecordMap(
      'holidays',
      (prev?.holidays || []).map((h) => ({ id: h.holidayId, val: h })),
      next.holidays.map((h) => ({ id: h.holidayId, val: h }))
    );
    diffRecordMap(
      'holidayImports',
      (prev?.holidayImports || []).map((h) => ({ id: h.importId, val: h })),
      next.holidayImports.map((h) => ({ id: h.importId, val: h }))
    );
    diffRecordMap(
      'leaves',
      (prev?.leaves || []).map((l) => ({ id: l.leaveId, val: l })),
      next.leaves.map((l) => ({ id: l.leaveId, val: l }))
    );
    diffRecordMap(
      'reportPreferences',
      (prev?.reportPreferences || []).map((r) => ({ id: r.preferenceId, val: r })),
      next.reportPreferences.map((r) => ({ id: r.preferenceId, val: r }))
    );
    diffRecordMap(
      'schedulerRuns',
      (prev?.schedulerRuns || []).map((r) => ({ id: r.runId, val: r })),
      next.schedulerRuns.map((r) => ({ id: r.runId, val: r }))
    );
    diffRecordMap(
      'sprintMigrations',
      (prev?.sprintMigrations || []).map((m) => ({ id: m.migrationId, val: m })),
      next.sprintMigrations.map((m) => ({ id: m.migrationId, val: m }))
    );
    diffRecordMap(
      'workFieldDefinitions',
      (prev?.workFieldDefinitions || []).map((f) => ({ id: f.fieldId, val: f })),
      next.workFieldDefinitions.map((f) => ({ id: f.fieldId, val: f }))
    );
    diffRecordMap(
      'workFieldOptions',
      (prev?.workFieldOptions || []).map((o) => ({ id: o.optionId, val: o })),
      next.workFieldOptions.map((o) => ({ id: o.optionId, val: o }))
    );
    diffRecordMap(
      'workFieldConfigurationVersions',
      (prev?.workFieldConfigurationVersions || []).map((v) => ({
        id: `v${v.version}`,
        val: v,
      })),
      next.workFieldConfigurationVersions.map((v) => ({
        id: `v${v.version}`,
        val: v,
      }))
    );
    diffRecordMap(
      'auditLogs',
      (prev?.auditLogs || []).map((a) => ({ id: a.auditId, val: a })),
      next.auditLogs.map((a) => ({ id: a.auditId, val: a }))
    );

    if (ops.length === 0) return;

    const CHUNK = 450;
    for (let i = 0; i < ops.length; i += CHUNK) {
      const batch = this.db.batch();
      for (const op of ops.slice(i, i + CHUNK)) {
        const ref = this.db.collection(op.col).doc(op.id);
        if (op.type === 'set') {
          batch.set(ref, op.data as FirebaseFirestore.DocumentData);
        } else {
          batch.delete(ref);
        }
      }
      await batch.commit();
    }
  }

  private async ensureFresh(force = false): Promise<StoreData> {
    if (!this.cached || force || Date.now() - this.lastSyncAt > this.syncTtlMs) {
      return this.loadFromFirestore();
    }
    return this.cached;
  }

  async read(): Promise<StoreData> {
    const run = this.queue.then(async () => {
      const data = await this.ensureFresh(false);
      return structuredClone(data);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async mutate<T>(fn: (draft: StoreData) => Promise<T> | T): Promise<T> {
    const run = this.queue.then(async () => {
      const current = await this.ensureFresh(false);
      const draft = structuredClone(current);
      const result = await fn(draft);
      await this.commitDiff(current, draft);
      this.cached = draft;
      this.lastSyncAt = Date.now();
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

export async function createActiveRepository(): Promise<IDataRepository> {
  if (process.env.DAYFLOW_USE_LOCAL_STORE !== 'true') {
    try {
      const firestoreRepo = new FirestoreStoreRepository();
      const ok = await firestoreRepo.probe();
      if (ok) {
        console.log('DayFlow persistence: Firestore active.');
        return firestoreRepo;
      }
      console.warn(
        'DayFlow persistence: Firestore access unavailable (missing IAM role); falling back to local store.'
      );
    } catch (err) {
      console.warn(
        'DayFlow persistence: Firestore initialization skipped; falling back to local store.',
        err instanceof Error ? err.message : ''
      );
    }
  }
  return new SerializedStoreRepository();
}
