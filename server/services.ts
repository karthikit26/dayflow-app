import { readSheet } from 'read-excel-file/node';
import {
  classifyUserDayState,
  diffDaysIsoDate,
  getAllRelevantHolidaysForDate,
  getDateTimePartsInTimezone,
  getDefaultSummarySprints,
  getHolidaysForDate,
  getSprintForDate,
  getWorkingWeekBounds,
  isValidIsoDate,
  sanitizeLeaveForViewer,
} from '../shared/workCalendar';
import type {
  AuditLogEntry,
  DailySubmission,
  HolidayImportRowPreview,
  HolidayRecord,
  HolidayScope,
  HolidayType,
  LeaveRecord,
  ProjectConfigurationVersion,
  ProjectSummary,
  ReportColumnPreference,
  ReportFilterPreferences,
  SemanticWorkStatus,
  SprintOverviewSummary,
  StoreData,
  TeamDailyOverviewRow,
  UserRecord,
  UserReportPreference,
  WorkEntry,
  WorkFieldConfigVersion,
  WorkFieldDefinition,
  WorkFieldOption,
} from '../src/types';
import { HOLIDAY_TYPES } from '../src/types';
import {
  canAccessProject,
  canManageProject,
  getAccessibleProjectIds,
  getManageableProjectIds,
  getProjectPermissionContext,
  getUserProjectIds,
} from './authz';
import { sanitizeSheetCell } from './googleWorkspace';
import { nextEntityId } from './store';

export class ServiceError extends Error {
  status: number;
  code?: string;
  details?: Record<string, unknown>;
  constructor(
    status: number,
    message: string,
    options?: { code?: string; details?: Record<string, unknown> }
  ) {
    super(message);
    this.status = status;
    this.code = options?.code;
    this.details = options?.details;
  }
}

export function appendAudit(
  draft: StoreData,
  params: Omit<AuditLogEntry, 'auditId' | 'timestamp'>
): void {
  draft.auditLogs.unshift({
    auditId: `AUD-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    ...params,
  });
  if (draft.auditLogs.length > 5000) {
    draft.auditLogs.length = 5000;
  }
}

export function snapshotGlobalConfigVersion(
  draft: StoreData,
  actorEmail: string
): WorkFieldConfigVersion {
  const nextVersion = (draft.systemSettings.activeConfigVersion || 1) + 1;
  const versionRecord: WorkFieldConfigVersion = {
    version: nextVersion,
    fields: structuredClone(draft.workFieldDefinitions),
    options: structuredClone(draft.workFieldOptions),
    createdBy: actorEmail,
    createdAt: new Date().toISOString(),
  };
  draft.workFieldConfigurationVersions.push(versionRecord);
  draft.systemSettings.activeConfigVersion = nextVersion;
  return versionRecord;
}

export function getLatestProjectConfigRecord(
  store: StoreData,
  projectId: string
): ProjectConfigurationVersion | undefined {
  const versions = store.projectConfigurationVersions
    .filter((v) => v.projectId === projectId)
    .sort((a, b) => b.version - a.version);
  return versions[0];
}

export function getEffectiveProjectConfig(
  store: StoreData,
  projectId: string
): {
  version: number;
  fields: WorkFieldDefinition[];
  options: WorkFieldOption[];
  isProjectOverride: boolean;
} {
  const project = store.projects.find((p) => p.projectId === projectId);
  if (project && project.useProjectConfig) {
    const latest = getLatestProjectConfigRecord(store, projectId);
    if (latest) {
      return {
        version: latest.version,
        fields: latest.configurationData.fields
          .slice()
          .sort((a, b) => a.displayOrder - b.displayOrder),
        options: latest.configurationData.options
          .slice()
          .sort((a, b) => a.displayOrder - b.displayOrder),
        isProjectOverride: true,
      };
    }
  }
  return {
    version: store.systemSettings.activeConfigVersion || 1,
    fields: store.workFieldDefinitions
      .slice()
      .sort((a, b) => a.displayOrder - b.displayOrder),
    options: store.workFieldOptions
      .slice()
      .sort((a, b) => a.displayOrder - b.displayOrder),
    isProjectOverride: false,
  };
}

export function snapshotProjectConfigVersion(
  draft: StoreData,
  projectId: string,
  fields: WorkFieldDefinition[],
  options: WorkFieldOption[],
  actorEmail: string
): ProjectConfigurationVersion {
  const project = draft.projects.find((p) => p.projectId === projectId);
  if (!project) {
    throw new ServiceError(404, 'Project not found.');
  }
  const latest = getLatestProjectConfigRecord(draft, projectId);
  const nextVersion = latest ? latest.version + 1 : 1;
  const record: ProjectConfigurationVersion = {
    configId: nextEntityId(
      draft,
      'proj_config',
      'PCFG',
      draft.projectConfigurationVersions.map((c) => c.configId)
    ),
    projectId,
    version: nextVersion,
    configurationData: {
      fields: structuredClone(fields),
      options: structuredClone(options),
    },
    createdBy: actorEmail,
    createdAt: new Date().toISOString(),
  };
  draft.projectConfigurationVersions.push(record);
  project.activeConfigVersion = nextVersion;
  project.useProjectConfig = true;
  project.updatedAt = new Date().toISOString();
  return record;
}

export function getEntryConfigForValidation(
  store: StoreData,
  projectId: string,
  configVersion: number,
  configScope?: 'global' | 'project',
  fieldValues?: Record<string, unknown>
): { fields: WorkFieldDefinition[]; options: WorkFieldOption[] } {
  const project = store.projects.find((p) => p.projectId === projectId);
  const hasProjectCustomKeys =
    fieldValues !== undefined &&
    Object.keys(fieldValues).some((k) => k.startsWith('pfld_'));

  if (
    configScope === 'project' ||
    hasProjectCustomKeys ||
    (configScope === undefined && project?.useProjectConfig)
  ) {
    const pv = store.projectConfigurationVersions.find(
      (v) => v.projectId === projectId && v.version === configVersion
    );
    if (pv) return pv.configurationData;
    const latest = getLatestProjectConfigRecord(store, projectId);
    if (latest) return latest.configurationData;
  }
  const gv = store.workFieldConfigurationVersions.find(
    (v) => v.version === configVersion
  );
  if (gv) return { fields: gv.fields, options: gv.options };
  return {
    fields: store.workFieldDefinitions,
    options: store.workFieldOptions,
  };
}

/**
 * Validates backdated work-entry creation/edits and closed-sprint corrections.
 * Daily completion is strictly optional and NEVER blocks work logging.
 */
export function validateWorkDateAndSprintRules(params: {
  draft: StoreData;
  actor: UserRecord;
  projectId: string;
  workDate: string;
  sprintId?: string;
  historicalCorrectionReason?: string;
  holidayExceptionReason?: string;
  existingHolidayExceptionReason?: string;
}): {
  resolvedSprintId?: string;
  requiresHistoricalAudit: boolean;
  isHolidayException: boolean;
  holidayNames: string[];
  resolvedHolidayExceptionReason?: string;
} {
  const {
    draft,
    actor,
    projectId,
    workDate,
    sprintId,
    historicalCorrectionReason,
    holidayExceptionReason,
    existingHolidayExceptionReason,
  } = params;

  const timezone = draft.systemSettings.timezone || 'Asia/Kolkata';
  const todayStr = getDateTimePartsInTimezone(new Date(), timezone).dateStr;
  const maxBackdateDays = draft.systemSettings.memberMaxBackdateDays ?? 14;
  const allowAdminHistorical =
    draft.systemSettings.allowAdminHistoricalCorrection ?? true;

  const daysBack = diffDaysIsoDate(workDate, todayStr);
  const isAdminForProject =
    actor.role === 'SUPER_ADMIN' || canManageProject(draft, actor, projectId);

  if (actor.role === 'MEMBER' || !isAdminForProject) {
    if (daysBack > maxBackdateDays) {
      throw new ServiceError(
        403,
        `Backdated work entries for Members are limited to ${maxBackdateDays} days. Contact a Project Admin for older corrections.`
      );
    }
    if (daysBack < -7) {
      throw new ServiceError(
        400,
        'Work date cannot be more than 7 days in the future.'
      );
    }
  }

  const holidaysOnDate = getHolidaysForDate(draft.holidays, workDate, projectId);
  const holidayNames = holidaysOnDate.map((h) => h.name);
  let isHolidayException = false;
  let resolvedHolidayExceptionReason: string | undefined;

  if (holidaysOnDate.length > 0) {
    if (actor.role === 'MEMBER' || !isAdminForProject) {
      throw new ServiceError(
        403,
        `Work logging is disabled on configured holiday (${holidayNames.join(
          ', '
        )}) for ${workDate}. Contact an authorized Admin if a holiday work exception is required.`,
        { code: 'HOLIDAY_BLOCKED', details: { holidayNames } }
      );
    }
    const effectiveHolidayReason =
      holidayExceptionReason?.trim() || existingHolidayExceptionReason?.trim() || '';
    if (effectiveHolidayReason.length < 5) {
      throw new ServiceError(
        400,
        `A holiday work exception reason (at least 5 characters) is required when logging or updating work on holiday (${holidayNames.join(
          ', '
        )}) for ${workDate}.`,
        { code: 'HOLIDAY_EXCEPTION_REASON_REQUIRED', details: { holidayNames } }
      );
    }
    isHolidayException = true;
    resolvedHolidayExceptionReason = effectiveHolidayReason;
  }

  let effectiveSprint = sprintId
    ? draft.sprints.find(
        (s) => s.sprintId === sprintId && s.projectId === projectId
      )
    : undefined;

  if (!effectiveSprint) {
    // Only associate unambiguously with the sprint covering the actual workDate
    const autoMatch = getSprintForDate(draft.sprints, projectId, workDate);
    if (autoMatch) {
      effectiveSprint = autoMatch;
    }
  }

  let requiresHistoricalAudit = false;

  if (effectiveSprint) {
    if (effectiveSprint.status === 'Archived') {
      throw new ServiceError(
        400,
        `Sprint "${effectiveSprint.name}" is Archived and cannot accept new work.`
      );
    }
    if (effectiveSprint.status === 'Paused') {
      throw new ServiceError(
        409,
        `Sprint "${effectiveSprint.name}" is currently Paused. An Admin must resume it before associating new work.`
      );
    }
    if (effectiveSprint.status === 'Closed') {
      if (!isAdminForProject) {
        throw new ServiceError(
          403,
          `Sprint "${effectiveSprint.name}" is Closed. Only an authorized Admin or Super Admin can log or edit closed-sprint corrections.`
        );
      }
      if (!allowAdminHistorical && actor.role !== 'SUPER_ADMIN') {
        throw new ServiceError(
          403,
          'Closed-sprint historical corrections are restricted to Super Admin by workspace policy.'
        );
      }
      if (
        !historicalCorrectionReason ||
        historicalCorrectionReason.trim().length < 5
      ) {
        throw new ServiceError(
          400,
          'A correction reason (at least 5 characters) is required when logging or modifying work in a Closed sprint.'
        );
      }
      requiresHistoricalAudit = true;
    }
  }

  return {
    resolvedSprintId: effectiveSprint?.sprintId,
    requiresHistoricalAudit,
    isHolidayException,
    holidayNames,
    resolvedHolidayExceptionReason,
  };
}

export function computeAccessibleProjects(
  store: StoreData,
  viewer: UserRecord
): ProjectSummary[] {
  const userMap = new Map(store.users.map((u) => [u.userId, u.name]));
  const accessible = getAccessibleProjectIds(store, viewer);

  return store.projects
    .filter((p) => accessible.has(p.projectId))
    .map((p) => {
      const ctx = getProjectPermissionContext(store, viewer, p);
      const memberships = store.projectMemberships.filter(
        (m) => m.projectId === p.projectId && m.membershipStatus === 'Active'
      );
      const entries = store.workEntries.filter((w) => w.projectId === p.projectId);
      return {
        ...p,
        ownerName: userMap.get(p.ownerUserId) || p.createdBy,
        adminCount: memberships.filter((m) => m.projectRole === 'PROJECT_ADMIN')
          .length,
        memberCount: memberships.filter((m) => m.projectRole === 'PROJECT_MEMBER')
          .length,
        totalEntries: entries.length,
        completedEntries: entries.filter((e) => e.semanticStatus === 'completed')
          .length,
        inProgressEntries: entries.filter(
          (e) => e.semanticStatus === 'in_progress'
        ).length,
        blockedEntries: entries.filter((e) => e.semanticStatus === 'blocked')
          .length,
        callerProjectRole: ctx.effectiveProjectRole,
        canManage: ctx.canManage,
      };
    });
}

export function computeTeamDailyOverview(
  store: StoreData,
  viewer: UserRecord,
  targetDate: string
): TeamDailyOverviewRow[] {
  const accessibleProjectIds = getAccessibleProjectIds(store, viewer);
  const manageableProjectIds = getManageableProjectIds(store, viewer);
  const viewerIsSuperAdmin = viewer.role === 'SUPER_ADMIN';
  const workingDays = store.systemSettings.workingDays || [1, 2, 3, 4, 5];

  const relevantUserIds = new Set<string>();
  if (viewerIsSuperAdmin) {
    for (const u of store.users) {
      if (u.status === 'Active') relevantUserIds.add(u.userId);
    }
  } else {
    relevantUserIds.add(viewer.userId);
    for (const m of store.projectMemberships) {
      if (
        m.membershipStatus === 'Active' &&
        accessibleProjectIds.has(m.projectId)
      ) {
        relevantUserIds.add(m.userId);
      }
    }
  }

  return store.users
    .filter((u) => u.status === 'Active' && relevantUserIds.has(u.userId))
    .map((user) => {
      const entries = store.workEntries.filter(
        (w) =>
          w.userId === user.userId &&
          w.workDate === targetDate &&
          (viewerIsSuperAdmin || accessibleProjectIds.has(w.projectId))
      );
      const submission = store.dailySubmissions.find(
        (s) => s.userId === user.userId && s.workDate === targetDate
      );
      const memberProjectIds = getUserProjectIds(store, user.userId);
      const maskedLeaves = store.leaves.map((l) =>
        sanitizeLeaveForViewer(
          l,
          viewer,
          manageableProjectIds,
          memberProjectIds
        )
      );
      const relevantHolidays = getAllRelevantHolidaysForDate(
        store.holidays,
        targetDate,
        accessibleProjectIds
      );
      const dayState = classifyUserDayState({
        userId: user.userId,
        date: targetDate,
        workEntryCount: entries.length,
        holidays: relevantHolidays,
        leaves: maskedLeaves,
        workingDays,
      });

      return {
        userId: user.userId,
        name: user.name,
        role: user.role,
        status: user.status,
        entriesTodayCount: entries.length,
        submissionStatusToday: submission ? submission.status : 'Pending',
        dayClassification: dayState.classification,
        dayLabel: dayState.label,
        recentSummariesToday: entries.map((w) => ({
          workId: w.workId,
          projectId: w.projectId,
          summary: w.summary,
          category: w.category,
          status: w.status,
          semanticStatus: w.semanticStatus,
          sprintId: w.sprintId,
          adoReference: w.adoReference,
          isAdminAttributed: Boolean(
            w.isAdminAttributed ||
              (w.createdByUserId && w.createdByUserId !== w.userId)
          ),
          createdBy: w.createdBy,
        })),
      };
    });
}

export function computeSprintOverviews(
  store: StoreData,
  accessibleProjectIds: Set<string>
): SprintOverviewSummary[] {
  const userNameMap = new Map(store.users.map((u) => [u.userId, u.name]));

  return store.sprints
    .filter((s) => accessibleProjectIds.has(s.projectId))
    .map((sprint) => {
      const entries = store.workEntries.filter(
        (w) => w.sprintId === sprint.sprintId && w.projectId === sprint.projectId
      );
      const completedCount = entries.filter(
        (e) => e.semanticStatus === 'completed'
      ).length;
      const inProgressCount = entries.filter(
        (e) => e.semanticStatus === 'in_progress'
      ).length;
      const blockedCount = entries.filter(
        (e) => e.semanticStatus === 'blocked'
      ).length;

      const catMap = new Map<string, number>();
      const memberMap = new Map<string, number>();
      const adoSet = new Set<string>();

      for (const e of entries) {
        catMap.set(e.category, (catMap.get(e.category) || 0) + 1);
        memberMap.set(e.userId, (memberMap.get(e.userId) || 0) + 1);
        if (e.adoReference) adoSet.add(e.adoReference);
      }

      return {
        ...sprint,
        totalEntries: entries.length,
        completedCount,
        inProgressCount,
        blockedCount,
        categoryBreakdown: Array.from(catMap.entries())
          .map(([category, count]) => ({ category, count }))
          .sort((a, b) => b.count - a.count),
        memberContributions: Array.from(memberMap.entries())
          .map(([userId, count]) => ({
            userId,
            name: userNameMap.get(userId) || userId,
            count,
          }))
          .sort((a, b) => b.count - a.count),
        adoReferences: Array.from(adoSet),
      };
    });
}

function normalizeSummarySentence(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const withCap = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  return /[.!?]$/.test(withCap) ? withCap : `${withCap}.`;
}

/**
 * Sprint-Based Weekly Team Update Generator (§9).
 * - Uses Shared Work Calendar Engine defaults: Mon–Fri selects active/current sprint; Sat–Sun selects most recently closed sprint.
 * - Supports explicit `sprintIds[]`, optional `projectId`, and optional Mon–Fri week range fallback.
 * - Never blocks on mandatory daily completion since daily submission is optional (§6.3).
 * - Output contains strictly two sections (`Work Completed` and `Work In Progress`) with zero employee names, dates, hours, or blocked items misrepresented as completed.
 */
export function generateWeeklyTeamUpdate(
  store: StoreData,
  actor: UserRecord,
  options: {
    sprintIds?: string[];
    weekStart?: string;
    weekEnd?: string;
    projectId?: string;
  }
): {
  empty: boolean;
  completedCount: number;
  inProgressCount: number;
  text: string;
  message?: string;
  selectionMode: string;
  selectionLabel: string;
  usedSprintIds: string[];
  periodStart: string;
  periodEnd: string;
} {
  const manageableProjects = getManageableProjectIds(store, actor);
  if (options.projectId && !manageableProjects.has(options.projectId)) {
    throw new ServiceError(
      403,
      'You do not have administrative permission for the requested project.'
    );
  }

  const timezone = store.systemSettings.timezone || 'Asia/Kolkata';
  const todayStr = getDateTimePartsInTimezone(new Date(), timezone).dateStr;

  const allowedProjectIds = options.projectId
    ? new Set([options.projectId])
    : manageableProjects;

  let targetSprints = [];
  let selectionMode = 'custom';
  let selectionLabel = '';
  let periodStart = options.weekStart || '';
  let periodEnd = options.weekEnd || '';

  if (options.sprintIds && options.sprintIds.length > 0) {
    const requestedSet = new Set(options.sprintIds);
    for (const sid of requestedSet) {
      const sp = store.sprints.find((s) => s.sprintId === sid);
      if (!sp) {
        throw new ServiceError(404, `Sprint "${sid}" was not found.`);
      }
      if (!manageableProjects.has(sp.projectId)) {
        throw new ServiceError(
          403,
          `You do not have administrative permission for sprint "${sp.name}".`
        );
      }
      if (options.projectId && sp.projectId !== options.projectId) {
        throw new ServiceError(
          400,
          `Sprint "${sp.name}" does not belong to the selected project.`
        );
      }
      targetSprints.push(sp);
    }
    selectionMode = targetSprints.length > 1 ? 'multi_sprint' : 'single_sprint';
    selectionLabel =
      targetSprints.length === 1
        ? `${targetSprints[0].name} (${targetSprints[0].startDate} to ${targetSprints[0].endDate})`
        : `${targetSprints.length} Selected Sprints`;
    const starts = targetSprints.map((s) => s.startDate).sort();
    const ends = targetSprints.map((s) => s.endDate).sort();
    periodStart = starts[0] || periodStart;
    periodEnd = ends[ends.length - 1] || periodEnd;
  } else if (options.weekStart && options.weekEnd) {
    const monFri = getWorkingWeekBounds(options.weekStart);
    periodStart = monFri.startDate;
    periodEnd = monFri.endDate;
    targetSprints = store.sprints.filter(
      (s) =>
        s.status !== 'Archived' &&
        allowedProjectIds.has(s.projectId) &&
        s.startDate <= periodEnd &&
        s.endDate >= periodStart
    );
    selectionMode = 'week_range';
    selectionLabel = `Working Week (${periodStart} to ${periodEnd})`;
  } else {
    const autoDefault = getDefaultSummarySprints(
      store.sprints,
      todayStr,
      allowedProjectIds
    );
    targetSprints = autoDefault.selectedSprints;
    selectionMode = autoDefault.mode;
    selectionLabel = autoDefault.label;
    periodStart = autoDefault.periodStart;
    periodEnd = autoDefault.periodEnd;
  }

  const targetSprintIdSet = new Set(targetSprints.map((s) => s.sprintId));

  // Eligible work entries:
  // If sprints exist and are selected, include entries explicitly linked to those sprints
  // OR unlinked entries in allowed projects whose workDate falls within that sprint's Mon–Fri bounds.
  const eligible = store.workEntries.filter((w) => {
    if (!allowedProjectIds.has(w.projectId)) return false;
    if (targetSprintIdSet.size > 0) {
      if (w.sprintId && targetSprintIdSet.has(w.sprintId)) return true;
      if (!w.sprintId) {
        return targetSprints.some(
          (sp) =>
            sp.projectId === w.projectId &&
            w.workDate >= sp.startDate &&
            w.workDate <= sp.endDate
        );
      }
      return false;
    }
    return Boolean(
      periodStart && periodEnd && w.workDate >= periodStart && w.workDate <= periodEnd
    );
  });

  const completedItems: string[] = [];
  const inProgressItems: string[] = [];
  const seenCompleted = new Set<string>();
  const seenInProgress = new Set<string>();

  for (const entry of eligible) {
    // Never misrepresent blocked items as Completed or ongoing in summary output
    if (entry.semanticStatus === 'blocked') continue;

    const sentence = normalizeSummarySentence(entry.summary);
    if (!sentence) continue;
    const key = sentence.toLowerCase();

    if (entry.semanticStatus === 'completed') {
      if (!seenCompleted.has(key)) {
        seenCompleted.add(key);
        completedItems.push(sentence);
      }
    } else if (entry.semanticStatus === 'in_progress') {
      if (!seenInProgress.has(key) && !seenCompleted.has(key)) {
        seenInProgress.add(key);
        inProgressItems.push(sentence);
      }
    }
  }

  const usedSprintIds = Array.from(targetSprintIdSet);

  if (completedItems.length === 0 && inProgressItems.length === 0) {
    return {
      empty: true,
      completedCount: 0,
      inProgressCount: 0,
      text: '',
      message:
        'There is no completed or in-progress work recorded for the selected sprint period.',
      selectionMode,
      selectionLabel,
      usedSprintIds,
      periodStart,
      periodEnd,
    };
  }

  const lines: string[] = ['Weekly Team Update', ''];

  lines.push('Work Completed', '');
  if (completedItems.length === 0) {
    lines.push('- No completed items recorded for this period.');
  } else {
    for (const item of completedItems) {
      lines.push(`- ${item}`);
    }
  }

  lines.push('', 'Work In Progress', '');
  if (inProgressItems.length === 0) {
    lines.push('- No ongoing items recorded for this period.');
  } else {
    for (const item of inProgressItems) {
      lines.push(`- ${item}`);
    }
  }

  return {
    empty: false,
    completedCount: completedItems.length,
    inProgressCount: inProgressItems.length,
    text: lines.join('\n'),
    selectionMode,
    selectionLabel,
    usedSprintIds,
    periodStart,
    periodEnd,
  };
}

/**
 * CSV & XLSX Bulk Holiday Parsing & Validation (§4.2)
 */
export function parseCsvMatrix(text: string): string[][] {
  const cleaned = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (cleaned[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  return rows;
}

function normalizeCellDate(cell: unknown): string {
  if (cell instanceof Date && !Number.isNaN(cell.getTime())) {
    return cell.toISOString().slice(0, 10);
  }
  if (typeof cell === 'number' && Number.isFinite(cell) && cell > 20000 && cell < 100000) {
    // Excel 1900 epoch serial fallback
    const utcMs = Math.round((cell - 25569) * 86_400_000);
    return new Date(utcMs).toISOString().slice(0, 10);
  }
  const str = String(cell ?? '').trim();
  if (!str) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  // Support DD/MM/YYYY or MM/DD/YYYY gracefully if unambiguous ISO-like or YYYY/MM/DD
  const slashYmd = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(str);
  if (slashYmd) {
    return `${slashYmd[1]}-${slashYmd[2].padStart(2, '0')}-${slashYmd[3].padStart(2, '0')}`;
  }
  return str;
}

function normalizeHolidayTypeValue(raw: string): HolidayType | null {
  const s = raw.trim().toLowerCase();
  if (!s) return 'Public Holiday';
  for (const ht of HOLIDAY_TYPES) {
    if (ht.toLowerCase() === s) return ht;
  }
  if (s === 'public') return 'Public Holiday';
  if (s === 'company') return 'Company Holiday';
  if (s === 'project') return 'Project Holiday';
  if (s === 'optional') return 'Optional Holiday';
  return null;
}

function normalizeScopeValue(raw: string): HolidayScope | null {
  const s = raw.trim().toLowerCase();
  if (!s || s === 'global' || s === 'company') return 'Global';
  if (s === 'project' || s === 'project-specific') return 'Project';
  return null;
}

export async function parseAndValidateHolidayImport(params: {
  store: StoreData;
  actor: UserRecord;
  fileType: 'csv' | 'xlsx';
  contentBase64: string;
}): Promise<{
  previews: HolidayImportRowPreview[];
  summary: {
    totalRows: number;
    validCount: number;
    invalidCount: number;
    duplicateCount: number;
    overlapCount: number;
  };
}> {
  const { store, actor, fileType, contentBase64 } = params;
  const rawBuffer = Buffer.from(contentBase64, 'base64');
  if (rawBuffer.length === 0) {
    throw new ServiceError(400, 'Uploaded file is empty.');
  }
  if (rawBuffer.length > 3 * 1024 * 1024) {
    throw new ServiceError(400, 'Uploaded file exceeds the 3 MB size limit.');
  }

  let matrix: unknown[][];
  if (fileType === 'csv') {
    matrix = parseCsvMatrix(rawBuffer.toString('utf8'));
  } else {
    try {
      matrix = (await readSheet(rawBuffer)) as unknown[][];
    } catch {
      throw new ServiceError(
        400,
        'Unable to read XLSX spreadsheet. Verify the file is a valid .xlsx workbook.'
      );
    }
  }

  if (matrix.length < 2) {
    throw new ServiceError(
      400,
      'Import file must include a header row and at least one data row.'
    );
  }
  if (matrix.length > 501) {
    throw new ServiceError(
      400,
      'Bulk import supports up to 500 holiday rows per batch.'
    );
  }

  const headers = matrix[0].map((h) =>
    String(h ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
  );

  const findCol = (aliases: string[]) =>
    headers.findIndex((h) => aliases.includes(h));

  const idxName = findCol(['holiday_name', 'name', 'title']);
  const idxStart = findCol(['start_date', 'date', 'from_date']);
  const idxEnd = findCol(['end_date', 'to_date']);
  const idxDesc = findCol(['description', 'notes', 'details']);
  const idxType = findCol(['holiday_type', 'type', 'category']);
  const idxScope = findCol(['scope']);
  const idxProject = findCol([
    'applicable_project',
    'applicable_projects',
    'project',
    'project_id',
  ]);

  if (idxName === -1 || idxStart === -1) {
    throw new ServiceError(
      400,
      'Missing required columns: "Holiday Name" and "Start Date". Download the template for exact headers.'
    );
  }

  const manageableProjects = getManageableProjectIds(store, actor);
  const allowProjHolidays =
    store.systemSettings.allowProjectAdminHolidays !== false;

  const projectLookup = new Map<string, string>();
  for (const p of store.projects) {
    projectLookup.set(p.projectId.toLowerCase(), p.projectId);
    projectLookup.set(p.name.trim().toLowerCase(), p.projectId);
  }

  const existingRecords = store.holidays;
  const acceptedInBatch: Array<{
    name: string;
    startDate: string;
    endDate: string;
    scope: HolidayScope;
    projectIds: string[];
  }> = [];

  const previews: HolidayImportRowPreview[] = [];

  for (let i = 1; i < matrix.length; i += 1) {
    const row = matrix[i];
    if (!row || row.every((c) => String(c ?? '').trim() === '')) continue;

    const name = String(row[idxName] ?? '').trim();
    const startDate = normalizeCellDate(row[idxStart]);
    const rawEnd = idxEnd >= 0 ? normalizeCellDate(row[idxEnd]) : '';
    const endDate = rawEnd || startDate;
    const description = idxDesc >= 0 ? String(row[idxDesc] ?? '').trim() : '';
    const rawType = idxType >= 0 ? String(row[idxType] ?? '').trim() : '';
    const rawScope = idxScope >= 0 ? String(row[idxScope] ?? '').trim() : '';
    const applicableProject =
      idxProject >= 0 ? String(row[idxProject] ?? '').trim() : '';

    const errors: string[] = [];
    if (!name || name.length < 2) {
      errors.push('Holiday Name must be at least 2 characters.');
    }
    if (!startDate || !isValidIsoDate(startDate)) {
      errors.push('Start Date must be a valid YYYY-MM-DD date.');
    }
    if (!endDate || !isValidIsoDate(endDate)) {
      errors.push('End Date must be a valid YYYY-MM-DD date.');
    } else if (startDate && isValidIsoDate(startDate) && endDate < startDate) {
      errors.push('End Date cannot precede Start Date.');
    }

    const parsedType = normalizeHolidayTypeValue(rawType);
    if (!parsedType) {
      errors.push(
        `Invalid Holiday Type "${rawType}". Use Public Holiday, Company Holiday, Project Holiday, or Optional Holiday.`
      );
    }

    const parsedScope = normalizeScopeValue(rawScope);
    if (!parsedScope) {
      errors.push(`Invalid Scope "${rawScope}". Use Global or Project.`);
    }

    const resolvedProjectIds: string[] = [];
    if (parsedScope === 'Project') {
      if (!applicableProject) {
        errors.push('Applicable Project is required when Scope is Project.');
      } else {
        const tokens = applicableProject
          .split(/[;,]+/)
          .map((t) => t.trim())
          .filter(Boolean);
        for (const token of tokens) {
          const found = projectLookup.get(token.toLowerCase());
          if (!found) {
            errors.push(`Project "${token}" was not found.`);
          } else if (!resolvedProjectIds.includes(found)) {
            resolvedProjectIds.push(found);
          }
        }
      }
    }

    if (actor.role !== 'SUPER_ADMIN') {
      if (parsedScope === 'Global') {
        errors.push('Only Super Admin may import Global holidays.');
      } else if (!allowProjHolidays) {
        errors.push('Project Admin holiday management is disabled in settings.');
      } else {
        for (const pid of resolvedProjectIds) {
          if (!manageableProjects.has(pid)) {
            errors.push(`No administrative permission for project ${pid}.`);
          }
        }
      }
    }

    let status: HolidayImportRowPreview['status'] =
      errors.length > 0 ? 'invalid' : 'valid';

    if (status === 'valid' && parsedScope) {
      const checkDuplicate = (other: {
        name: string;
        startDate: string;
        endDate: string;
        scope: HolidayScope;
        projectIds: string[];
      }) =>
        other.name.trim().toLowerCase() === name.toLowerCase() &&
        other.startDate === startDate &&
        other.endDate === endDate &&
        other.scope === parsedScope &&
        (parsedScope === 'Global' ||
          other.projectIds.some((pid) => resolvedProjectIds.includes(pid)));

      const checkOverlap = (other: {
        startDate: string;
        endDate: string;
        scope: HolidayScope;
        projectIds: string[];
      }) => {
        if (!(startDate <= other.endDate && endDate >= other.startDate)) {
          return false;
        }
        if (parsedScope === 'Global' || other.scope === 'Global') {
          return parsedScope === other.scope;
        }
        return other.projectIds.some((pid) => resolvedProjectIds.includes(pid));
      };

      const dupExisting = existingRecords.find(checkDuplicate);
      const dupBatch = acceptedInBatch.find(checkDuplicate);
      if (dupExisting || dupBatch) {
        status = 'duplicate';
        errors.push(
          'Duplicate holiday matching name, date range, and scope.'
        );
      } else {
        const overlapExisting = existingRecords.find(checkOverlap);
        const overlapBatch = acceptedInBatch.find(checkOverlap);
        if (overlapExisting || overlapBatch) {
          status = 'overlap';
          const ref = overlapExisting || overlapBatch;
          errors.push(
            `Overlaps existing/staged holiday (${ref?.startDate} to ${ref?.endDate}).`
          );
        }
      }
    }

    if (status === 'valid' && parsedScope) {
      acceptedInBatch.push({
        name,
        startDate,
        endDate,
        scope: parsedScope,
        projectIds: resolvedProjectIds,
      });
    }

    previews.push({
      rowNumber: i + 1,
      name,
      startDate,
      endDate,
      description,
      holidayType: parsedType || rawType || 'Public Holiday',
      scope: parsedScope || rawScope || 'Global',
      applicableProject,
      resolvedProjectIds,
      status,
      errors,
    });
  }

  return {
    previews,
    summary: {
      totalRows: previews.length,
      validCount: previews.filter((r) => r.status === 'valid').length,
      invalidCount: previews.filter((r) => r.status === 'invalid').length,
      duplicateCount: previews.filter((r) => r.status === 'duplicate').length,
      overlapCount: previews.filter((r) => r.status === 'overlap').length,
    },
  };
}

export function buildHolidayTemplateCsv(): string {
  return [
    'Holiday Name,Start Date,End Date,Description,Holiday Type,Scope,Applicable Project',
    'Republic Day,2026-01-26,2026-01-26,National Public Holiday,Public Holiday,Global,',
    'Annual Engineering Offsite,2026-12-18,2026-12-19,Two-day company holiday,Company Holiday,Global,',
    'Release Freeze Break,2026-12-24,2026-12-24,Project specific holiday,Project Holiday,Project,PRJ-001',
  ].join('\n');
}

/**
 * Role-Scoped Progress & Work Reports (§8)
 * Zero work-hour / expected-hours metrics; strict RBAC project & ownership isolation.
 */
export interface WorkReportQueryParams {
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
  unbounded?: boolean;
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

export function getDefaultReportColumns(role: UserRecord['role']): ReportColumnPreference[] {
  const base: ReportColumnPreference[] = [
    { columnId: 'workDate', visible: true, order: 0, width: 120 },
    { columnId: 'project', visible: true, order: 1, width: 150 },
    { columnId: 'member', visible: role !== 'MEMBER', order: 2, width: 150 },
    { columnId: 'summary', visible: true, order: 3, width: 280 },
    { columnId: 'details', visible: false, order: 4, width: 240 },
    { columnId: 'category', visible: true, order: 5, width: 140 },
    { columnId: 'status', visible: true, order: 6, width: 130 },
    { columnId: 'sprint', visible: true, order: 7, width: 170 },
    { columnId: 'adoReference', visible: true, order: 8, width: 140 },
    { columnId: 'createdBy', visible: true, order: 9, width: 160 },
    { columnId: 'createdAt', visible: false, order: 10, width: 160 },
    { columnId: 'updatedAt', visible: false, order: 11, width: 160 },
  ];
  return base;
}

export function queryWorkReports(
  store: StoreData,
  viewer: UserRecord,
  query: WorkReportQueryParams
): {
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
} {
  const accessibleProjectIds = getAccessibleProjectIds(store, viewer);
  const manageableProjectIds = getManageableProjectIds(store, viewer);

  if (query.projectId && !accessibleProjectIds.has(query.projectId)) {
    throw new ServiceError(403, 'Access denied for requested project.');
  }

  const projectMap = new Map(store.projects.map((p) => [p.projectId, p.name]));
  const userMap = new Map(store.users.map((u) => [u.userId, u]));
  const sprintMap = new Map(store.sprints.map((s) => [s.sprintId, s.name]));

  const filteredEntries = store.workEntries.filter((w) => {
    if (!accessibleProjectIds.has(w.projectId)) return false;

    if (viewer.role === 'MEMBER') {
      if (w.userId !== viewer.userId) return false;
    } else if (viewer.role === 'ADMIN') {
      if (w.userId !== viewer.userId && !manageableProjectIds.has(w.projectId)) {
        return false;
      }
    }

    if (query.projectId && w.projectId !== query.projectId) return false;
    if (query.sprintId && w.sprintId !== query.sprintId) return false;
    if (query.userId) {
      if (viewer.role === 'MEMBER' && query.userId !== viewer.userId) return false;
      if (w.userId !== query.userId) return false;
    }
    if (query.semanticStatus && w.semanticStatus !== query.semanticStatus) {
      return false;
    }
    if (query.category && w.category !== query.category) return false;
    if (query.startDate && w.workDate < query.startDate) return false;
    if (query.endDate && w.workDate > query.endDate) return false;

    if (query.search && query.search.trim()) {
      const needle = query.search.trim().toLowerCase();
      const memberName = (userMap.get(w.userId)?.name || '').toLowerCase();
      const projectName = (projectMap.get(w.projectId) || '').toLowerCase();
      const sprintName = w.sprintId
        ? (sprintMap.get(w.sprintId) || '').toLowerCase()
        : '';
      const hay = `${w.summary} ${w.category} ${w.status} ${w.adoReference || ''} ${memberName} ${projectName} ${sprintName}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });

  const catCounts = new Map<string, number>();
  let completed = 0;
  let inProgress = 0;
  let blocked = 0;
  let adminAttributed = 0;

  const mapped: WorkReportRow[] = filteredEntries.map((w) => {
    if (w.semanticStatus === 'completed') completed += 1;
    else if (w.semanticStatus === 'blocked') blocked += 1;
    else inProgress += 1;

    const isAttributed = Boolean(
      w.isAdminAttributed || (w.createdByUserId && w.createdByUserId !== w.userId)
    );
    if (isAttributed) adminAttributed += 1;
    catCounts.set(w.category, (catCounts.get(w.category) || 0) + 1);

    const creator = w.createdByUserId ? userMap.get(w.createdByUserId) : undefined;
    const creatorDisplay = isAttributed
      ? `${creator?.name || w.createdBy || 'Admin'} (${w.createdByRole || 'ADMIN'})`
      : creator?.name || userMap.get(w.userId)?.name || w.createdBy;

    const detailsVal =
      typeof w.fieldValues?.fld_details === 'string'
        ? w.fieldValues.fld_details
        : typeof w.fieldValues?.details === 'string'
        ? w.fieldValues.details
        : '';

    return {
      workId: w.workId,
      workDate: w.workDate,
      projectId: w.projectId,
      projectName: projectMap.get(w.projectId) || w.projectId,
      userId: w.userId,
      memberName: userMap.get(w.userId)?.name || w.userId,
      summary: w.summary,
      details: detailsVal,
      category: w.category,
      status: w.status,
      semanticStatus: w.semanticStatus,
      sprintId: w.sprintId || '',
      sprintName: w.sprintId ? sprintMap.get(w.sprintId) || w.sprintId : '',
      adoReference: w.adoReference || '',
      createdBy: creatorDisplay,
      createdByUserId: w.createdByUserId || w.userId,
      createdByRole: w.createdByRole || 'MEMBER',
      isAdminAttributed: isAttributed,
      historicalCorrectionReason: w.historicalCorrectionReason,
      isHolidayException: Boolean(w.isHolidayException),
      holidayExceptionReason: w.holidayExceptionReason,
      holidayNames: getHolidaysForDate(store.holidays, w.workDate, w.projectId).map(
        (h) => h.name
      ),
      createdAt: w.createdAt,
      updatedAt: w.updatedAt,
    };
  });

  const sortBy = query.sortBy || 'workDate';
  const dir = query.sortDir === 'asc' ? 1 : -1;

  mapped.sort((a, b) => {
    const key = sortBy as keyof WorkReportRow;
    const va = String(a[key] ?? '');
    const vb = String(b[key] ?? '');
    const cmp = va.localeCompare(vb);
    if (cmp !== 0) return cmp * dir;
    return b.createdAt.localeCompare(a.createdAt);
  });

  const maxSize = query.unbounded ? 10000 : 100;
  const pageSize = Math.min(maxSize, Math.max(10, query.pageSize || 25));
  const totalCount = mapped.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const page = Math.min(totalPages, Math.max(1, query.page || 1));
  const offset = (page - 1) * pageSize;

  return {
    rows: mapped.slice(offset, offset + pageSize),
    totalCount,
    page,
    pageSize,
    totalPages,
    summaryCounts: {
      total: totalCount,
      completed,
      inProgress,
      blocked,
      adminAttributed,
      categoryBreakdown: Array.from(catCounts.entries())
        .map(([category, count]) => ({ category, count }))
        .sort((a, b) => b.count - a.count),
    },
  };
}

export function serializeReportRowsToCsv(
  rows: WorkReportRow[],
  columns: ReportColumnPreference[]
): string {
  const activeCols = columns
    .filter((c) => c.visible)
    .slice()
    .sort((a, b) => a.order - b.order);

  const labelMap: Record<string, string> = {
    workDate: 'Work Date',
    project: 'Project',
    member: 'Member',
    summary: 'Work Summary',
    details: 'Description',
    category: 'Category',
    status: 'Status',
    sprint: 'Sprint',
    adoReference: 'ADO Reference',
    createdBy: 'Created By',
    createdAt: 'Created At',
    updatedAt: 'Updated At',
  };

  const getCell = (row: WorkReportRow, colId: string): string => {
    switch (colId) {
      case 'workDate':
        return row.workDate;
      case 'project':
        return row.projectName;
      case 'member':
        return row.memberName;
      case 'summary':
        return row.summary;
      case 'details':
        return row.details;
      case 'category':
        return row.category;
      case 'status':
        return row.status;
      case 'sprint':
        return row.sprintName;
      case 'adoReference':
        return row.adoReference;
      case 'createdBy':
        return row.isAdminAttributed ? `${row.createdBy} [Admin Logged]` : row.createdBy;
      case 'createdAt':
        return row.createdAt;
      case 'updatedAt':
        return row.updatedAt;
      default:
        return '';
    }
  };

  const escapeCsv = (val: unknown): string => {
    const safe = String(sanitizeSheetCell(val));
    if (/[",\n\r]/.test(safe)) {
      return `"${safe.replace(/"/g, '""')}"`;
    }
    return safe;
  };

  const headerLine = activeCols
    .map((c) => escapeCsv(labelMap[c.columnId] || c.columnId))
    .join(',');
  const dataLines = rows.map((r) =>
    activeCols.map((c) => escapeCsv(getCell(r, c.columnId))).join(',')
  );
  return [headerLine, ...dataLines].join('\n');
}

export function getOrBuildUserReportPreference(
  store: StoreData,
  viewer: UserRecord
): UserReportPreference {
  const existing = store.reportPreferences.find(
    (p) => p.userId === viewer.userId
  );
  if (existing) {
    // Strip Member column visibility from raw return if viewer downgraded to MEMBER
    const cols = existing.columns.map((c) =>
      viewer.role === 'MEMBER' && c.columnId === 'member'
        ? { ...c, visible: false }
        : c
    );
    return { ...existing, columns: cols };
  }
  return {
    preferenceId: viewer.userId,
    userId: viewer.userId,
    roleAtSave: viewer.role,
    columns: getDefaultReportColumns(viewer.role),
    defaultFilters: {} as ReportFilterPreferences,
    sortBy: 'workDate',
    sortDir: 'desc',
    pageSize: 25,
    updatedAt: new Date().toISOString(),
  };
}

export function sanitizeUserForViewer(
  user: UserRecord,
  viewer: UserRecord,
  sharedPeerEmails: boolean
): UserRecord {
  if (viewer.role === 'SUPER_ADMIN' || user.userId === viewer.userId) {
    return user;
  }
  return {
    ...user,
    email: sharedPeerEmails ? user.email : '',
  };
}

export function sanitizeLeaveListForViewer(
  store: StoreData,
  viewer: UserRecord
): LeaveRecord[] {
  const accessibleProjects = getAccessibleProjectIds(store, viewer);
  const manageableProjects = getManageableProjectIds(store, viewer);

  return store.leaves
    .filter((l) => {
      if (viewer.role === 'SUPER_ADMIN') return true;
      if (l.userId === viewer.userId) return true;
      const memberPids = getUserProjectIds(store, l.userId);
      return memberPids.some((pid) => accessibleProjects.has(pid));
    })
    .map((l) => {
      const memberPids = getUserProjectIds(store, l.userId);
      return sanitizeLeaveForViewer(
        l,
        viewer,
        manageableProjects,
        memberPids
      );
    });
}

export function sanitizeHolidayListForViewer(
  store: StoreData,
  viewer: UserRecord
): HolidayRecord[] {
  if (viewer.role === 'SUPER_ADMIN') return store.holidays;
  const accessible = getAccessibleProjectIds(store, viewer);
  return store.holidays.filter(
    (h) =>
      h.scope === 'Global' ||
      h.projectIds.some((pid) => accessible.has(pid))
  );
}
