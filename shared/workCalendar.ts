import type {
  HolidayRecord,
  LeaveRecord,
  Sprint,
  SprintConfig,
  UserRole,
} from '../src/types';

export const STANDARD_WORKING_DAYS = [1, 2, 3, 4, 5] as const;

export interface TimezoneDateParts {
  dateStr: string;
  timeStr: string;
  weekday: number; // 0 = Sun .. 6 = Sat
  year: number;
  month: number;
  day: number;
}

export interface WorkingWeekBounds {
  startDate: string; // Monday YYYY-MM-DD
  endDate: string; // Friday YYYY-MM-DD
}

export interface FinancialYearInfo {
  financialYearStartYear: number;
  financialYearEndYear: number;
  financialYearShort: string; // e.g. '27'
  financialYearLabel: string; // e.g. 'FY 27'
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
}

export type DayClassification =
  | 'work_recorded'
  | 'no_work_recorded'
  | 'holiday'
  | 'leave'
  | 'non_working_day';

export interface UserDayAvailability {
  userId: string;
  date: string;
  isWorkingDay: boolean;
  isWeekend: boolean;
  classification: DayClassification;
  workEntryCount: number;
  holidays: HolidayRecord[];
  leaves: LeaveRecord[];
  label: string;
}

export const DEFAULT_SPRINT_CONFIG: SprintConfig = {
  prefix: 'Sprint',
  namingTemplate: '{prefix} {number} (FY {financial_year})',
  startingNumber: 1,
  fyStartMonth: 4,
  fyStartDay: 1,
  resetNumberingOnFyChange: true,
  autoGenerateEnabled: true,
};

function parseIsoDateTuple(isoDate: string): [number, number, number] {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) {
    throw new Error(`Invalid ISO date string "${isoDate}". Expected YYYY-MM-DD.`);
  }
  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
  ];
}

export function isValidIsoDate(isoDate: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return false;
  const [y, m, d] = parseIsoDateTuple(isoDate);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = parseIsoDateTuple(isoDate);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function diffDaysIsoDate(earlierIso: string, laterIso: string): number {
  const [y1, m1, d1] = parseIsoDateTuple(earlierIso);
  const [y2, m2, d2] = parseIsoDateTuple(laterIso);
  const utc1 = Date.UTC(y1, m1 - 1, d1);
  const utc2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((utc2 - utc1) / 86_400_000);
}

export function getWeekdayIsoDate(isoDate: string): number {
  const [y, m, d] = parseIsoDateTuple(isoDate);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function getDateTimePartsInTimezone(
  date: Date,
  timezone = 'Asia/Kolkata'
): TimezoneDateParts {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      weekday: 'short',
    });
    const parts = formatter.formatToParts(date);
    const map: Record<string, string> = {};
    for (const p of parts) {
      map[p.type] = p.value;
    }
    const hour = map.hour === '24' ? '00' : map.hour;
    const weekdayMap: Record<string, number> = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
    };
    const year = Number.parseInt(map.year, 10);
    const month = Number.parseInt(map.month, 10);
    const day = Number.parseInt(map.day, 10);
    return {
      dateStr: `${map.year}-${map.month}-${map.day}`,
      timeStr: `${hour}:${map.minute}`,
      weekday: weekdayMap[map.weekday] ?? date.getUTCDay(),
      year,
      month,
      day,
    };
  } catch {
    const iso = date.toISOString();
    return {
      dateStr: iso.slice(0, 10),
      timeStr: iso.slice(11, 16),
      weekday: date.getUTCDay(),
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
    };
  }
}

export function isWeekendDate(
  isoDate: string,
  workingDays: readonly number[] = STANDARD_WORKING_DAYS
): boolean {
  const wd = getWeekdayIsoDate(isoDate);
  const allowed = workingDays.length > 0 ? workingDays : STANDARD_WORKING_DAYS;
  return !allowed.includes(wd);
}

/**
 * Authoritative Monday–Friday working week bounds for any calendar date.
 * - Mon..Fri maps to that week's Mon..Fri.
 * - Sat maps (-5..-1) to that week's Mon..Fri.
 * - Sun maps (-6..-2) to the just-ended week's Mon..Fri.
 */
export function getWorkingWeekBounds(referenceDateStr: string): WorkingWeekBounds {
  const wd = getWeekdayIsoDate(referenceDateStr);
  const mondayOffset = wd === 0 ? -6 : 1 - wd;
  const startDate = shiftIsoDate(referenceDateStr, mondayOffset);
  const endDate = shiftIsoDate(startDate, 4);
  return { startDate, endDate };
}

export function getPreviousWorkingWeek(
  referenceDateStr: string
): WorkingWeekBounds {
  const current = getWorkingWeekBounds(referenceDateStr);
  const startDate = shiftIsoDate(current.startDate, -7);
  return { startDate, endDate: shiftIsoDate(startDate, 4) };
}

export function getNextWorkingWeek(
  referenceDateStr: string
): WorkingWeekBounds {
  const current = getWorkingWeekBounds(referenceDateStr);
  const startDate = shiftIsoDate(current.startDate, 7);
  return { startDate, endDate: shiftIsoDate(startDate, 4) };
}

export function getWorkingWeekDates(mondayStr: string): string[] {
  const bounds = getWorkingWeekBounds(mondayStr);
  return [0, 1, 2, 3, 4].map((offset) => shiftIsoDate(bounds.startDate, offset));
}

export function getDateRangeList(startDate: string, endDate: string): string[] {
  const days: string[] = [];
  if (startDate > endDate) return days;
  const span = diffDaysIsoDate(startDate, endDate);
  const safeSpan = Math.min(span, 366);
  for (let i = 0; i <= safeSpan; i += 1) {
    days.push(shiftIsoDate(startDate, i));
  }
  return days;
}

/**
 * Computes exact UTC ISO instant for local YYYY-MM-DD at a target HH:mm:ss.SSS in `timezone`,
 * respecting DST offsets accurately.
 */
export function localDateTimeToUtcIso(
  dateStr: string,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  timezone = 'Asia/Kolkata'
): string {
  const [y, m, d] = parseIsoDateTuple(dateStr);
  let guess = Date.UTC(y, m - 1, d, hour, minute, second, ms);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = getDateTimePartsInTimezone(new Date(guess), timezone);
    const [hh, mm] = parts.timeStr.split(':').map((v) => Number.parseInt(v, 10));
    const observedUtcEquivalent = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      hh || 0,
      mm || 0,
      second,
      ms
    );
    const desiredUtcEquivalent = Date.UTC(y, m - 1, d, hour, minute, second, ms);
    const delta = desiredUtcEquivalent - observedUtcEquivalent;
    if (delta === 0) break;
    guess += delta;
  }
  return new Date(guess).toISOString();
}

export function getSprintEndBoundaryUtcIso(
  fridayDateStr: string,
  timezone = 'Asia/Kolkata'
): string {
  return localDateTimeToUtcIso(fridayDateStr, 23, 59, 59, 999, timezone);
}

/**
 * Configurable Financial Year calculator.
 * Default: April 1 (fyStartMonth=4, fyStartDay=1).
 * For 2026-04-01 .. 2027-03-31 -> FY 27 (financialYearShort = '27').
 * For Jan 1 start (fyStartMonth=1, fyStartDay=1): 2026-01-01 .. 2026-12-31 -> FY 26.
 */
export function getFinancialYearInfo(
  dateStr: string,
  fyStartMonth = 4,
  fyStartDay = 1
): FinancialYearInfo {
  const [y, m, d] = parseIsoDateTuple(dateStr);
  const safeMonth = Math.min(12, Math.max(1, fyStartMonth));
  const safeDay = Math.min(28, Math.max(1, fyStartDay));

  const isBeforeStart =
    m < safeMonth || (m === safeMonth && d < safeDay);
  const startYear = isBeforeStart ? y - 1 : y;
  const isCalendarYear = safeMonth === 1 && safeDay === 1;
  const endYear = isCalendarYear ? startYear : startYear + 1;
  const shortNum = endYear % 100;
  const financialYearShort = String(shortNum).padStart(2, '0');

  const fyStart = `${startYear}-${String(safeMonth).padStart(2, '0')}-${String(
    safeDay
  ).padStart(2, '0')}`;
  const nextFyStart = `${startYear + 1}-${String(safeMonth).padStart(
    2,
    '0'
  )}-${String(safeDay).padStart(2, '0')}`;
  const fyEnd = shiftIsoDate(nextFyStart, -1);

  return {
    financialYearStartYear: startYear,
    financialYearEndYear: endYear,
    financialYearShort,
    financialYearLabel: `FY ${financialYearShort}`,
    startDate: fyStart,
    endDate: fyEnd,
  };
}

export function formatSprintName(
  template: string,
  params: { prefix: string; number: number; financialYear: string }
): string {
  const tpl = (template || DEFAULT_SPRINT_CONFIG.namingTemplate).trim();
  return tpl
    .replace(/\{prefix\}/gi, params.prefix || 'Sprint')
    .replace(/\{number\}/gi, String(params.number))
    .replace(/\{financial_year\}/gi, params.financialYear)
    .replace(/\{fy\}/gi, params.financialYear)
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Holiday helpers
 */
export function doesHolidayCoverDate(
  holiday: Pick<HolidayRecord, 'startDate' | 'endDate' | 'recurringAnnually'>,
  dateStr: string
): boolean {
  if (dateStr >= holiday.startDate && dateStr <= holiday.endDate) {
    return true;
  }
  if (!holiday.recurringAnnually) return false;
  // Recurring annually across years while keeping exact start..end MM-DD span
  const [sy, sm, sd] = parseIsoDateTuple(holiday.startDate);
  const [ey, em, ed] = parseIsoDateTuple(holiday.endDate);
  const [ty] = parseIsoDateTuple(dateStr);
  if (sy === ey) {
    const shiftedStart = `${ty}-${String(sm).padStart(2, '0')}-${String(
      sd
    ).padStart(2, '0')}`;
    const shiftedEnd = `${ty}-${String(em).padStart(2, '0')}-${String(
      ed
    ).padStart(2, '0')}`;
    return dateStr >= shiftedStart && dateStr <= shiftedEnd;
  }
  return false;
}

export function getHolidaysForDate(
  holidays: HolidayRecord[],
  dateStr: string,
  projectId?: string
): HolidayRecord[] {
  return holidays.filter((h) => {
    if (!doesHolidayCoverDate(h, dateStr)) return false;
    if (h.scope === 'Global') return true;
    if (!projectId) return false;
    return Array.isArray(h.projectIds) && h.projectIds.includes(projectId);
  });
}

export function getAllRelevantHolidaysForDate(
  holidays: HolidayRecord[],
  dateStr: string,
  accessibleProjectIds?: Set<string>
): HolidayRecord[] {
  return holidays.filter((h) => {
    if (!doesHolidayCoverDate(h, dateStr)) return false;
    if (h.scope === 'Global') return true;
    if (!accessibleProjectIds) return true;
    return h.projectIds.some((pid) => accessibleProjectIds.has(pid));
  });
}

export function isHolidayDate(
  holidays: HolidayRecord[],
  dateStr: string,
  projectId?: string
): boolean {
  return getHolidaysForDate(holidays, dateStr, projectId).length > 0;
}

export function isWorkingDay(
  dateStr: string,
  holidays: HolidayRecord[],
  projectId?: string,
  workingDays: readonly number[] = STANDARD_WORKING_DAYS
): boolean {
  if (isWeekendDate(dateStr, workingDays)) return false;
  if (isHolidayDate(holidays, dateStr, projectId)) return false;
  return true;
}

/**
 * Leave helpers
 */
export function getLeavesForUserOnDate(
  leaves: LeaveRecord[],
  userId: string,
  dateStr: string
): LeaveRecord[] {
  return leaves.filter(
    (l) =>
      l.status !== 'Cancelled' &&
      l.userId === userId &&
      dateStr >= l.startDate &&
      dateStr <= l.endDate
  );
}

export function sanitizeLeaveForViewer(
  leave: LeaveRecord,
  viewer: { userId: string; role: UserRole },
  manageableProjectIds: Set<string>,
  memberProjectIds: string[]
): LeaveRecord {
  const isOwner = leave.userId === viewer.userId;
  const isSuperAdmin = viewer.role === 'SUPER_ADMIN';
  const isManagingAdmin =
    viewer.role === 'ADMIN' &&
    memberProjectIds.some((pid) => manageableProjectIds.has(pid));

  if (isOwner || isSuperAdmin || isManagingAdmin) {
    return {
      ...leave,
      projectIds: leave.projectIds ?? memberProjectIds,
      isMaskedForPrivacy: false,
    };
  }

  return {
    ...leave,
    leaveType: 'Other',
    reason: undefined,
    projectIds: leave.projectIds ?? memberProjectIds,
    isMaskedForPrivacy: true,
  };
}

/**
 * Sprint helpers
 */
export function normalizeSprintStatusValue(status: string): Sprint['status'] {
  if (status === 'Planned') return 'Scheduled';
  if (status === 'Completed') return 'Closed';
  if (
    status === 'Scheduled' ||
    status === 'Active' ||
    status === 'Paused' ||
    status === 'Closed' ||
    status === 'Archived'
  ) {
    return status;
  }
  return 'Scheduled';
}

export function getSprintForDate(
  sprints: Sprint[],
  projectId: string,
  dateStr: string
): Sprint | undefined {
  const projectSprints = sprints.filter(
    (s) => s.projectId === projectId && s.status !== 'Archived'
  );
  // Exact range match; prefer Active > Paused > Scheduled > Closed
  const priority: Record<string, number> = {
    Active: 4,
    Paused: 3,
    Scheduled: 2,
    Closed: 1,
  };
  const matches = projectSprints
    .filter((s) => dateStr >= s.startDate && dateStr <= s.endDate)
    .sort((a, b) => (priority[b.status] || 0) - (priority[a.status] || 0));
  return matches[0];
}

export function normalizeSprintName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function getSprintWorkingWeekKey(
  projectId: string,
  startDate: string
): string {
  return `${projectId}::${getWorkingWeekBounds(startDate).startDate}`;
}

function extractNumericSprintToken(s: Pick<Sprint, 'sprintNumber' | 'name'>): number | null {
  if (typeof s.sprintNumber === 'number' && Number.isFinite(s.sprintNumber)) {
    return s.sprintNumber;
  }
  const m = /\b(\d+)\b/.exec(s.name || '');
  if (!m) return null;
  const parsed = Number.parseInt(m[1], 10);
  return Number.isNaN(parsed) ? null : parsed;
}

export function computeNextSprintNumber(
  projectSprints: Sprint[],
  targetStartDate: string,
  config?: Partial<SprintConfig>
): { sprintNumber: number; financialYear: string } {
  const merged = { ...DEFAULT_SPRINT_CONFIG, ...(config || {}) };
  const fy = getFinancialYearInfo(
    targetStartDate,
    merged.fyStartMonth,
    merged.fyStartDay
  );
  const financialYear = fy.financialYearShort;

  const relevant = merged.resetNumberingOnFyChange
    ? projectSprints.filter((s) => {
        if (s.financialYear) {
          return s.financialYear === financialYear;
        }
        return s.startDate >= fy.startDate && s.startDate <= fy.endDate;
      })
    : projectSprints;

  let maxNum = 0;
  for (const s of relevant) {
    const n = extractNumericSprintToken(s);
    if (n !== null && n > maxNum) {
      maxNum = n;
    }
  }

  const sprintNumber =
    maxNum === 0 ? Math.max(1, merged.startingNumber || 1) : maxNum + 1;

  return { sprintNumber, financialYear };
}

export function suggestSprintSchedule(params: {
  sprints: Sprint[];
  projectId: string;
  todayStr: string;
  config?: Partial<SprintConfig>;
  sourceSprint?: Sprint;
}): {
  startDate: string;
  endDate: string;
  sprintNumber: number;
  financialYear: string;
  name: string;
  objective: string;
  status: 'Scheduled' | 'Active';
} {
  const { sprints, projectId, todayStr, config, sourceSprint } = params;
  const merged = { ...DEFAULT_SPRINT_CONFIG, ...(config || {}) };
  const projectSprints = sprints.filter(
    (s) => s.projectId === projectId && s.status !== 'Archived'
  );

  let candidate = sourceSprint
    ? getNextWorkingWeek(sourceSprint.endDate)
    : isWeekendDate(todayStr)
    ? getNextWorkingWeek(todayStr)
    : getWorkingWeekBounds(todayStr);

  for (let i = 0; i < 104; i += 1) {
    const hasConflict = projectSprints.some((s) => {
      const sWeek = getWorkingWeekBounds(s.startDate).startDate;
      if (sWeek === candidate.startDate) return true;
      return s.startDate <= candidate.endDate && s.endDate >= candidate.startDate;
    });
    if (!hasConflict) break;
    candidate = getNextWorkingWeek(candidate.endDate);
  }

  const { sprintNumber, financialYear } = computeNextSprintNumber(
    sprints.filter((s) => s.projectId === projectId),
    candidate.startDate,
    merged
  );

  let suggestedName = formatSprintName(merged.namingTemplate, {
    prefix: merged.prefix,
    number: sprintNumber,
    financialYear,
  });

  if (sourceSprint?.name) {
    const suffixMatch = /\s([—–:-]\s+.+)$/.exec(sourceSprint.name.trim());
    if (suffixMatch?.[1]) {
      const candidateWithTopic = `${suggestedName} ${suffixMatch[1].trim()}`;
      if (
        !projectSprints.some(
          (s) => normalizeSprintName(s.name) === normalizeSprintName(candidateWithTopic)
        )
      ) {
        suggestedName = candidateWithTopic;
      }
    }
  }

  // Ensure suggested name does not collide with any existing sprint name in this project
  if (
    projectSprints.some(
      (s) => normalizeSprintName(s.name) === normalizeSprintName(suggestedName)
    )
  ) {
    suggestedName = `${suggestedName} (${candidate.startDate})`;
  }

  const isCurrentWorkingWeek =
    !isWeekendDate(todayStr) &&
    todayStr >= candidate.startDate &&
    todayStr <= candidate.endDate;

  return {
    startDate: candidate.startDate,
    endDate: candidate.endDate,
    sprintNumber,
    financialYear,
    name: suggestedName,
    objective: sourceSprint?.objective || '',
    status: isCurrentWorkingWeek ? 'Active' : 'Scheduled',
  };
}


export interface DefaultSummarySprintsSelection {
  isWeekend: boolean;
  mode: 'weekday_current' | 'weekend_most_recent_closed' | 'fallback_latest';
  label: string;
  selectedSprints: Sprint[];
  periodStart: string;
  periodEnd: string;
}

export function getDefaultSummarySprints(
  sprints: Sprint[],
  todayStr: string,
  allowedProjectIds?: Set<string>
): DefaultSummarySprintsSelection {
  const wd = getWeekdayIsoDate(todayStr);
  const isWeekend = wd === 0 || wd === 6;
  const scoped = sprints.filter(
    (s) =>
      s.status !== 'Archived' &&
      (!allowedProjectIds || allowedProjectIds.has(s.projectId))
  );
  const currentWeek = getWorkingWeekBounds(todayStr);

  if (!isWeekend) {
    const currentWeekSprints = scoped.filter(
      (s) =>
        s.status === 'Active' ||
        s.status === 'Paused' ||
        (s.startDate <= todayStr && s.endDate >= todayStr)
    );
    if (currentWeekSprints.length > 0) {
      return {
        isWeekend: false,
        mode: 'weekday_current',
        label: `Current Working Week (${currentWeek.startDate} to ${currentWeek.endDate})`,
        selectedSprints: currentWeekSprints,
        periodStart: currentWeek.startDate,
        periodEnd: currentWeek.endDate,
      };
    }
  }

  // Weekend OR no active weekday sprint yet: pick most recently closed Mon-Fri sprint cycle
  const closedCandidates = scoped
    .filter((s) => s.status === 'Closed' && s.endDate <= todayStr)
    .sort((a, b) => b.endDate.localeCompare(a.endDate));

  if (closedCandidates.length > 0) {
    const latestEnd = closedCandidates[0].endDate;
    const latestClosedWeek = getWorkingWeekBounds(latestEnd);
    const matchingClosed = closedCandidates.filter(
      (s) =>
        s.endDate === latestEnd ||
        (s.startDate >= latestClosedWeek.startDate &&
          s.endDate <= latestClosedWeek.endDate)
    );
    return {
      isWeekend,
      mode: 'weekend_most_recent_closed',
      label: isWeekend
        ? `Weekend Summary — Most Recently Closed Sprint (${latestClosedWeek.startDate} to ${latestClosedWeek.endDate})`
        : `Most Recently Closed Sprint (${latestClosedWeek.startDate} to ${latestClosedWeek.endDate})`,
      selectedSprints: matchingClosed,
      periodStart: latestClosedWeek.startDate,
      periodEnd: latestClosedWeek.endDate,
    };
  }

  // Fallback if no closed sprint exists yet (e.g. brand-new workspace started on a Saturday)
  const previousWeek = isWeekend ? currentWeek : getPreviousWorkingWeek(todayStr);
  return {
    isWeekend,
    mode: 'fallback_latest',
    label: isWeekend
      ? `Weekend Summary — Latest Mon–Fri Period (${previousWeek.startDate} to ${previousWeek.endDate})`
      : `Working Week (${currentWeek.startDate} to ${currentWeek.endDate})`,
    selectedSprints: [],
    periodStart: previousWeek.startDate,
    periodEnd: previousWeek.endDate,
  };
}

/**
 * Day classification & Team Availability (never infers confirmed absence from missing logs)
 */
export function classifyUserDayState(params: {
  userId: string;
  date: string;
  workEntryCount: number;
  holidays: HolidayRecord[];
  leaves: LeaveRecord[];
  projectId?: string;
  workingDays?: readonly number[];
}): UserDayAvailability {
  const {
    userId,
    date,
    workEntryCount,
    holidays,
    leaves,
    projectId,
    workingDays = STANDARD_WORKING_DAYS,
  } = params;

  const weekend = isWeekendDate(date, workingDays);
  const holidaysOnDate = getHolidaysForDate(holidays, date, projectId);
  const leavesOnDate = getLeavesForUserOnDate(leaves, userId, date);

  let classification: DayClassification;
  let label: string;

  if (workEntryCount > 0) {
    classification = 'work_recorded';
    label = `Work Recorded (${workEntryCount})`;
  } else if (weekend) {
    classification = 'non_working_day';
    label = 'Non-Working Day';
  } else if (holidaysOnDate.length > 0) {
    classification = 'holiday';
    label = `Holiday · ${holidaysOnDate[0].name}`;
  } else if (leavesOnDate.length > 0) {
    classification = 'leave';
    const l = leavesOnDate[0];
    label =
      l.durationType === 'Half Day'
        ? `Half-Day Leave${l.halfDayPeriod ? ` (${l.halfDayPeriod})` : ''}`
        : l.isMaskedForPrivacy
        ? 'On Leave'
        : `Leave · ${l.leaveType}`;
  } else {
    classification = 'no_work_recorded';
    label = 'No Work Recorded';
  }

  return {
    userId,
    date,
    isWorkingDay: !weekend && holidaysOnDate.length === 0,
    isWeekend: weekend,
    classification,
    workEntryCount,
    holidays: holidaysOnDate,
    leaves: leavesOnDate,
    label,
  };
}
