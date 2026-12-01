import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  Download,
  Edit3,
  FileSpreadsheet,
  Plus,
  Trash2,
  Upload,
  UserMinus,
  X,
} from 'lucide-react';
import {
  HOLIDAY_TYPES,
  LEAVE_TYPES,
  type HolidayImportRowPreview,
  type HolidayRecord,
  type HolidayScope,
  type HolidayType,
  type HalfDayPeriod,
  type LeaveDurationType,
  type LeaveRecord,
  type LeaveType,
} from '../types';
import {
  confirmHolidayImport,
  createHoliday,
  createLeave,
  deleteHoliday,
  deleteLeave,
  fetchTeamCalendar,
  getNextWorkingWeek,
  getPreviousWorkingWeek,
  getWorkingWeekBounds,
  previewHolidayImport,
  updateHoliday,
  updateLeave,
  type BootstrapPayload,
  type TeamCalendarResponse,
} from '../lib/api';
import { ConfirmDialog } from './ConfirmDialog';
import { StatusText } from './StatusText';

interface CalendarHolidaysLeavesProps {
  data: BootstrapPayload;
  activeProjectId: string;
  onRefresh: () => Promise<void>;
  onToast: (tone: 'success' | 'error' | 'info', message: string) => void;
  isPreviewMode?: boolean;
}

type SubTab = 'calendar' | 'holidays' | 'leaves';

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function getMonthBounds(ym: string): { startDate: string; endDate: string } {
  const [yStr, mStr] = ym.split('-');
  const y = Number.parseInt(yStr, 10);
  const m = Number.parseInt(mStr, 10);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    startDate: `${yStr}-${mStr}-01`,
    endDate: `${yStr}-${mStr}-${String(lastDay).padStart(2, '0')}`,
  };
}

function shiftMonthYm(ym: string, delta: number): string {
  const [yStr, mStr] = ym.split('-');
  const dt = new Date(
    Date.UTC(Number.parseInt(yStr, 10), Number.parseInt(mStr, 10) - 1 + delta, 1)
  );
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
}

function formatDayColumnHeader(isoDate: string): {
  weekday: string;
  day: string;
  month: string;
} {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
  }).format(dt);
  const month = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'short',
  }).format(dt);
  return {
    weekday,
    day: String(d).padStart(2, '0'),
    month,
  };
}

export const CalendarHolidaysLeavesScreen: React.FC<CalendarHolidaysLeavesProps> = ({
  data,
  activeProjectId,
  onRefresh,
  onToast,
  isPreviewMode = false,
}) => {
  const isSuperAdmin = !isPreviewMode && data.currentUser.role === 'SUPER_ADMIN';
  const isAdmin = !isPreviewMode && data.currentUser.role === 'ADMIN';
  const canManageAnyHoliday =
    isSuperAdmin ||
    (isAdmin &&
      (data.systemSettings.allowProjectAdminHolidays ?? true) &&
      data.projects.some((p) => p.canManage && p.status !== 'Archived'));
  const canManageAnyLeave = isSuperAdmin || isAdmin;

  const manageableProjects = useMemo(
    () => data.projects.filter((p) => p.canManage && p.status !== 'Archived'),
    [data.projects]
  );
  const projectMap = useMemo(
    () => new Map(data.projects.map((p) => [p.projectId, p])),
    [data.projects]
  );
  const userMap = useMemo(
    () => new Map(data.users.map((u) => [u.userId, u])),
    [data.users]
  );

  const [subTab, setSubTab] = useState<SubTab>('calendar');

  // =========================================================================
  // SUBTAB 1: TEAM AVAILABILITY CALENDAR STATE
  // =========================================================================
  const [calMode, setCalMode] = useState<'week' | 'month'>('week');
  const [calRefDate, setCalRefDate] = useState<string>(data.todayInTz);
  const [calMonthYm, setCalMonthYm] = useState<string>(
    data.todayInTz.slice(0, 7)
  );
  const [calProjectId, setCalProjectId] = useState<string>(activeProjectId);
  const [calendarData, setCalendarData] = useState<TeamCalendarResponse | null>(
    null
  );
  const [calLoading, setCalLoading] = useState(false);
  const [calError, setCalError] = useState<string | null>(null);

  useEffect(() => {
    setCalProjectId(activeProjectId);
  }, [activeProjectId]);

  const calRange = useMemo(() => {
    if (calMode === 'week') {
      return getWorkingWeekBounds(calRefDate);
    }
    return getMonthBounds(calMonthYm);
  }, [calMode, calRefDate, calMonthYm]);

  const loadCalendar = useCallback(async () => {
    setCalLoading(true);
    setCalError(null);
    try {
      const res = await fetchTeamCalendar({
        startDate: calRange.startDate,
        endDate: calRange.endDate,
        projectId: calProjectId || undefined,
      });
      setCalendarData(res);
    } catch (err) {
      setCalError(
        err instanceof Error ? err.message : 'Unable to load availability calendar.'
      );
    } finally {
      setCalLoading(false);
    }
  }, [calRange.startDate, calRange.endDate, calProjectId]);

  useEffect(() => {
    if (subTab === 'calendar') {
      void loadCalendar();
    }
  }, [subTab, loadCalendar, data.workEntries.length, data.holidays.length, data.leaves.length]);

  const calendarHolidaysList = useMemo(() => {
    if (!calendarData) return [];
    const seen = new Map<string, HolidayRecord>();
    for (const entry of calendarData.holidaysInRange) {
      for (const h of entry.holidays) {
        if (!seen.has(h.holidayId)) seen.set(h.holidayId, h);
      }
    }
    return Array.from(seen.values());
  }, [calendarData]);

  // =========================================================================
  // SUBTAB 2: HOLIDAYS STATE (CRUD + CSV/XLSX IMPORT)
  // =========================================================================
  const [holYearFilter, setHolYearFilter] = useState<string>(
    data.todayInTz.slice(0, 4)
  );
  const [holScopeFilter, setHolScopeFilter] = useState<string>('');
  const [showHolidayForm, setShowHolidayForm] = useState(false);
  const [editingHoliday, setEditingHoliday] = useState<HolidayRecord | null>(
    null
  );
  const [holName, setHolName] = useState('');
  const [holStart, setHolStart] = useState(data.todayInTz);
  const [holEnd, setHolEnd] = useState(data.todayInTz);
  const [holDesc, setHolDesc] = useState('');
  const [holType, setHolType] = useState<HolidayType>('Company Holiday');
  const [holScope, setHolScope] = useState<HolidayScope>(
    isSuperAdmin ? 'Global' : 'Project'
  );
  const [holProjectIds, setHolProjectIds] = useState<string[]>(
    activeProjectId ? [activeProjectId] : []
  );
  const [holRecurring, setHolRecurring] = useState(false);
  const [deleteHolidayTarget, setDeleteHolidayTarget] =
    useState<HolidayRecord | null>(null);

  // Import state
  const [showImportPanel, setShowImportPanel] = useState(false);
  const [importFileName, setImportFileName] = useState('');
  const [importFileType, setImportFileType] = useState<'csv' | 'xlsx'>('csv');
  const [importPreviews, setImportPreviews] = useState<
    HolidayImportRowPreview[]
  >([]);
  const [importSummary, setImportSummary] = useState<{
    totalRows: number;
    validCount: number;
    invalidCount: number;
    duplicateCount: number;
    overlapCount: number;
  } | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const filteredHolidays = useMemo(() => {
    return data.holidays.filter((h) => {
      if (
        holYearFilter &&
        !h.startDate.startsWith(holYearFilter) &&
        !h.endDate.startsWith(holYearFilter)
      ) {
        return false;
      }
      if (holScopeFilter && h.scope !== holScopeFilter) return false;
      if (
        activeProjectId &&
        h.scope === 'Project' &&
        !h.projectIds.includes(activeProjectId)
      ) {
        return false;
      }
      return true;
    });
  }, [data.holidays, holYearFilter, holScopeFilter, activeProjectId]);

  const canModifyHolidayRecord = useCallback(
    (h: HolidayRecord) => {
      if (isPreviewMode) return false;
      if (isSuperAdmin) return true;
      if (!isAdmin || !(data.systemSettings.allowProjectAdminHolidays ?? true)) {
        return false;
      }
      if (h.scope === 'Global') return false;
      return (
        h.projectIds.length > 0 &&
        h.projectIds.every((pid) => projectMap.get(pid)?.canManage)
      );
    },
    [
      isPreviewMode,
      isSuperAdmin,
      isAdmin,
      data.systemSettings.allowProjectAdminHolidays,
      projectMap,
    ]
  );

  const openNewHoliday = () => {
    setEditingHoliday(null);
    setHolName('');
    setHolStart(data.todayInTz);
    setHolEnd(data.todayInTz);
    setHolDesc('');
    setHolType(isSuperAdmin ? 'Company Holiday' : 'Project Holiday');
    setHolScope(isSuperAdmin ? 'Global' : 'Project');
    setHolProjectIds(
      activeProjectId && projectMap.get(activeProjectId)?.canManage
        ? [activeProjectId]
        : manageableProjects[0]
        ? [manageableProjects[0].projectId]
        : []
    );
    setHolRecurring(false);
    setShowHolidayForm(true);
    setError(null);
  };

  const openEditHoliday = (h: HolidayRecord) => {
    setEditingHoliday(h);
    setHolName(h.name);
    setHolStart(h.startDate);
    setHolEnd(h.endDate);
    setHolDesc(h.description || '');
    setHolType(h.holidayType);
    setHolScope(h.scope);
    setHolProjectIds(h.projectIds || []);
    setHolRecurring(Boolean(h.recurringAnnually));
    setShowHolidayForm(true);
    setError(null);
  };

  const toggleHolidayProject = (pid: string) => {
    setHolProjectIds((prev) =>
      prev.includes(pid) ? prev.filter((id) => id !== pid) : [...prev, pid]
    );
  };

  const handleSaveHoliday = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (holEnd < holStart) {
      setError('End date cannot precede start date.');
      return;
    }
    if (holScope === 'Project' && holProjectIds.length === 0) {
      setError('Select at least one applicable project for a Project holiday.');
      return;
    }
    setBusy(true);
    try {
      const payload = {
        name: holName.trim(),
        startDate: holStart,
        endDate: holEnd,
        description: holDesc.trim(),
        holidayType: holType,
        scope: holScope,
        projectIds: holScope === 'Global' ? [] : holProjectIds,
        recurringAnnually: holRecurring,
      };
      if (editingHoliday) {
        await updateHoliday(editingHoliday.holidayId, payload);
        onToast('success', `Updated holiday "${payload.name}".`);
      } else {
        await createHoliday(payload);
        onToast('success', `Added holiday "${payload.name}".`);
      }
      setShowHolidayForm(false);
      setEditingHoliday(null);
      await onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save holiday';
      setError(msg);
      onToast('error', msg);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDeleteHoliday = async () => {
    if (!deleteHolidayTarget) return;
    setBusy(true);
    try {
      await deleteHoliday(deleteHolidayTarget.holidayId);
      onToast('success', `Deleted holiday "${deleteHolidayTarget.name}".`);
      setDeleteHolidayTarget(null);
      await onRefresh();
    } catch (err) {
      onToast(
        'error',
        err instanceof Error ? err.message : 'Failed to delete holiday'
      );
      setDeleteHolidayTarget(null);
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadHolidayTemplate = async () => {
    try {
      const res = await fetch('/api/holidays/template', {
        credentials: 'same-origin',
      });
      if (!res.ok) throw new Error(`Download failed (${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'dayflow-holiday-template.csv';
      a.click();
      URL.revokeObjectURL(url);
      onToast('success', 'Holiday CSV template downloaded.');
    } catch (err) {
      onToast(
        'error',
        err instanceof Error ? err.message : 'Failed to download template'
      );
    }
  };

  const handleUploadHolidayFile = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const ext = file.name.toLowerCase().endsWith('.xlsx') ? 'xlsx' : 'csv';
    setError(null);
    setBusy(true);
    try {
      const buf = await file.arrayBuffer();
      const contentBase64 = arrayBufferToBase64(buf);
      const preview = await previewHolidayImport({
        fileName: file.name,
        fileType: ext,
        contentBase64,
      });
      setImportFileName(file.name);
      setImportFileType(ext);
      setImportPreviews(preview.previews);
      setImportSummary(preview.summary);
      setShowImportPanel(true);
      onToast(
        'info',
        `Parsed ${preview.summary.totalRows} row(s): ${preview.summary.validCount} valid.`
      );
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Unable to parse holiday file.';
      setError(msg);
      onToast('error', msg);
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  const handleConfirmImport = async () => {
    const validRows = importPreviews.filter((r) => r.status === 'valid');
    if (validRows.length === 0) {
      setError('No valid rows available to import.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await confirmHolidayImport({
        fileName: importFileName || 'holidays-import',
        fileType: importFileType,
        rows: validRows.map((r) => ({
          name: r.name,
          startDate: r.startDate,
          endDate: r.endDate,
          description: r.description || '',
          holidayType: r.holidayType || 'Company Holiday',
          scope: r.scope === 'Global' ? 'Global' : 'Project',
          projectIds: r.resolvedProjectIds || [],
        })),
      });
      onToast(
        'success',
        `Imported ${res.importedCount} holiday${
          res.importedCount === 1 ? '' : 's'
        }${
          res.skippedRows.length > 0
            ? ` (${res.skippedRows.length} skipped)`
            : ''
        }.`
      );
      setImportPreviews([]);
      setImportSummary(null);
      setShowImportPanel(false);
      await onRefresh();
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to confirm holiday import';
      setError(msg);
      onToast('error', msg);
    } finally {
      setBusy(false);
    }
  };

  // =========================================================================
  // SUBTAB 3: LEAVE MANAGEMENT STATE
  // =========================================================================
  const [leaveStatusFilter, setLeaveStatusFilter] = useState<string>('Recorded');
  const [leaveMemberFilter, setLeaveMemberFilter] = useState<string>('');
  const [showLeaveForm, setShowLeaveForm] = useState(false);
  const [editingLeave, setEditingLeave] = useState<LeaveRecord | null>(null);
  const [leaveUserId, setLeaveUserId] = useState<string>(
    data.currentUser.userId
  );
  const [leaveStart, setLeaveStart] = useState(data.todayInTz);
  const [leaveEnd, setLeaveEnd] = useState(data.todayInTz);
  const [leaveType, setLeaveType] = useState<LeaveType>('Annual Leave');
  const [leaveDuration, setLeaveDuration] =
    useState<LeaveDurationType>('Full Day');
  const [leaveHalfPeriod, setLeaveHalfPeriod] =
    useState<HalfDayPeriod>('Morning');
  const [leaveReason, setLeaveReason] = useState('');
  const [deleteLeaveTarget, setDeleteLeaveTarget] =
    useState<LeaveRecord | null>(null);

  const eligibleLeaveUsers = useMemo(() => {
    if (isSuperAdmin) return data.users.filter((u) => u.status === 'Active');
    if (isAdmin) {
      const managedIds = new Set(manageableProjects.map((p) => p.projectId));
      const allowedUserIds = new Set<string>([data.currentUser.userId]);
      for (const m of data.projectMemberships) {
        if (m.membershipStatus === 'Active' && managedIds.has(m.projectId)) {
          allowedUserIds.add(m.userId);
        }
      }
      return data.users.filter(
        (u) => u.status === 'Active' && allowedUserIds.has(u.userId)
      );
    }
    return [];
  }, [
    isSuperAdmin,
    isAdmin,
    data.users,
    data.currentUser.userId,
    data.projectMemberships,
    manageableProjects,
  ]);

  const filteredLeaves = useMemo(() => {
    return data.leaves.filter((l) => {
      if (leaveStatusFilter && l.status !== leaveStatusFilter) return false;
      if (leaveMemberFilter && l.userId !== leaveMemberFilter) return false;
      if (
        activeProjectId &&
        l.projectIds &&
        !l.projectIds.includes(activeProjectId)
      ) {
        return false;
      }
      return true;
    });
  }, [data.leaves, leaveStatusFilter, leaveMemberFilter, activeProjectId]);

  const canModifyLeaveRecord = useCallback(
    (l: LeaveRecord) => {
      if (isPreviewMode) return false;
      if (isSuperAdmin) return true;
      if (!isAdmin) return false;
      return eligibleLeaveUsers.some((u) => u.userId === l.userId);
    },
    [isPreviewMode, isSuperAdmin, isAdmin, eligibleLeaveUsers]
  );

  const openNewLeave = () => {
    setEditingLeave(null);
    setLeaveUserId(
      eligibleLeaveUsers[0]?.userId || data.currentUser.userId
    );
    setLeaveStart(data.todayInTz);
    setLeaveEnd(data.todayInTz);
    setLeaveType('Annual Leave');
    setLeaveDuration('Full Day');
    setLeaveHalfPeriod('Morning');
    setLeaveReason('');
    setShowLeaveForm(true);
    setError(null);
  };

  const openEditLeave = (l: LeaveRecord) => {
    setEditingLeave(l);
    setLeaveUserId(l.userId);
    setLeaveStart(l.startDate);
    setLeaveEnd(l.endDate);
    setLeaveType(l.leaveType);
    setLeaveDuration(l.durationType);
    setLeaveHalfPeriod(l.halfDayPeriod || 'Morning');
    setLeaveReason(l.reason || '');
    setShowLeaveForm(true);
    setError(null);
  };

  const handleSaveLeave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const effectiveEnd = leaveDuration === 'Half Day' ? leaveStart : leaveEnd;
    if (effectiveEnd < leaveStart) {
      setError('Leave end date cannot precede start date.');
      return;
    }
    setBusy(true);
    try {
      if (editingLeave) {
        await updateLeave(editingLeave.leaveId, {
          startDate: leaveStart,
          endDate: effectiveEnd,
          leaveType,
          durationType: leaveDuration,
          halfDayPeriod:
            leaveDuration === 'Half Day' ? leaveHalfPeriod : null,
          reason: leaveReason.trim(),
        });
        onToast('success', 'Leave record updated.');
      } else {
        await createLeave({
          userId: leaveUserId,
          startDate: leaveStart,
          endDate: effectiveEnd,
          leaveType,
          durationType: leaveDuration,
          halfDayPeriod:
            leaveDuration === 'Half Day' ? leaveHalfPeriod : undefined,
          reason: leaveReason.trim() || undefined,
        });
        onToast('success', 'Team member leave recorded.');
      }
      setShowLeaveForm(false);
      setEditingLeave(null);
      await onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save leave';
      setError(msg);
      onToast('error', msg);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleLeaveCancelled = async (l: LeaveRecord) => {
    setBusy(true);
    try {
      const nextStatus = l.status === 'Cancelled' ? 'Recorded' : 'Cancelled';
      await updateLeave(l.leaveId, { status: nextStatus });
      onToast('success', `Leave marked as ${nextStatus}.`);
      await onRefresh();
    } catch (err) {
      onToast(
        'error',
        err instanceof Error ? err.message : 'Unable to update leave status'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDeleteLeave = async () => {
    if (!deleteLeaveTarget) return;
    setBusy(true);
    try {
      await deleteLeave(deleteLeaveTarget.leaveId);
      onToast('success', 'Leave record deleted.');
      setDeleteLeaveTarget(null);
      await onRefresh();
    } catch (err) {
      onToast(
        'error',
        err instanceof Error ? err.message : 'Failed to delete leave'
      );
      setDeleteLeaveTarget(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <p className="text-xs text-slate-500">
            <span className="font-mono tabular-nums">{data.todayInTz}</span> ·{' '}
            {data.systemSettings.timezone} · Mon–Fri Working Week
          </p>
          <h1 className="mt-1 font-display text-2xl font-bold tracking-tight text-slate-900">
            Calendar, Holidays &amp; Leave
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Shared Mon–Fri working calendar displaying holidays, team leave availability, active sprints, and recorded work presence.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setSubTab('calendar');
              setError(null);
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium ${
              subTab === 'calendar'
                ? 'bg-slate-900 text-white'
                : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            <CalendarIcon className="h-3.5 w-3.5" />
            <span>Availability Calendar</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setSubTab('holidays');
              setError(null);
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium ${
              subTab === 'holidays'
                ? 'bg-slate-900 text-white'
                : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            <span>Holidays ({data.holidays.length})</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setSubTab('leaves');
              setError(null);
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium ${
              subTab === 'leaves'
                ? 'bg-slate-900 text-white'
                : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            <UserMinus className="h-3.5 w-3.5" />
            <span>Team Leave ({data.leaves.filter((l) => l.status !== 'Cancelled').length})</span>
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800"
        >
          {error}
        </div>
      )}

      {/* ================================================================= */}
      {/* SUBTAB 1: AVAILABILITY CALENDAR                                   */}
      {/* ================================================================= */}
      {subTab === 'calendar' && (
        <div className="space-y-4">
          {/* Controls */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex rounded-lg bg-slate-100 p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setCalMode('week')}
                  className={`rounded-md px-3 py-1.5 font-medium ${
                    calMode === 'week'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600'
                  }`}
                >
                  Mon–Fri Week
                </button>
                <button
                  type="button"
                  onClick={() => setCalMode('month')}
                  className={`rounded-md px-3 py-1.5 font-medium ${
                    calMode === 'month'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600'
                  }`}
                >
                  Full Month
                </button>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    if (calMode === 'week') {
                      setCalRefDate(getPreviousWorkingWeek(calRefDate).startDate);
                    } else {
                      setCalMonthYm(shiftMonthYm(calMonthYm, -1));
                    }
                  }}
                  className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50"
                  title="Previous"
                  aria-label="Previous period"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCalRefDate(data.todayInTz);
                    setCalMonthYm(data.todayInTz.slice(0, 7));
                  }}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Current
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (calMode === 'week') {
                      setCalRefDate(getNextWorkingWeek(calRefDate).startDate);
                    } else {
                      setCalMonthYm(shiftMonthYm(calMonthYm, 1));
                    }
                  }}
                  className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50"
                  title="Next"
                  aria-label="Next period"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>

              <span className="font-mono text-xs text-slate-600 tabular-nums">
                {calRange.startDate} to {calRange.endDate}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <select
                aria-label="Filter calendar by project"
                value={calProjectId}
                onChange={(e) => setCalProjectId(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
              >
                <option value="">All Authorized Projects</option>
                {data.projects.map((p) => (
                  <option key={p.projectId} value={p.projectId}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {calError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800">
              {calError}
            </div>
          )}

          {/* Active Sprints & Holidays Context Strip */}
          {calendarData &&
            (calendarData.sprintsInRange.length > 0 ||
              calendarHolidaysList.length > 0) && (
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {calendarData.sprintsInRange.length > 0 && (
                  <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2">
                    <h2 className="font-display text-xs font-semibold uppercase tracking-wider text-slate-500">
                      Sprints Covering Selected Period
                    </h2>
                    <div className="space-y-1.5 text-xs">
                      {calendarData.sprintsInRange.map((sp) => (
                        <div
                          key={sp.sprintId}
                          className="flex flex-wrap items-center justify-between gap-2"
                        >
                          <div className="text-slate-800">
                            <span className="font-semibold">{sp.name}</span>
                            <span className="ml-2 text-slate-400">
                              {projectMap.get(sp.projectId)?.name || sp.projectId} ·{' '}
                              <span className="font-mono tabular-nums">
                                {sp.startDate}–{sp.endDate}
                              </span>
                            </span>
                          </div>
                          <StatusText status={sp.status} />
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {calendarHolidaysList.length > 0 && (
                  <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2">
                    <h2 className="font-display text-xs font-semibold uppercase tracking-wider text-slate-500">
                      Holidays in Selected Period
                    </h2>
                    <div className="space-y-1.5 text-xs">
                      {calendarHolidaysList.map((h) => (
                        <div
                          key={h.holidayId}
                          className="flex flex-wrap items-center justify-between gap-2"
                        >
                          <div>
                            <span className="font-semibold text-sky-900">
                              {h.name}
                            </span>
                            <span className="ml-2 font-mono text-slate-500 tabular-nums">
                              {h.startDate === h.endDate
                                ? h.startDate
                                : `${h.startDate} to ${h.endDate}`}
                            </span>
                          </div>
                          <span className="text-slate-500">
                            {h.scope === 'Global'
                              ? 'Global'
                              : h.projectIds
                                  .map((pid) => projectMap.get(pid)?.name || pid)
                                  .join(', ')}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

          {/* Legend */}
          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600 px-1">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-emerald-500" />
              Work Recorded
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-sky-500" />
              Holiday
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-indigo-500" />
              Recorded Leave
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm bg-slate-200" />
              Weekend (Non-Working Day)
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-sm border border-slate-300 bg-white" />
              No Work Recorded
            </span>
          </div>

          {/* Matrix Table */}
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            {calLoading && !calendarData ? (
              <div className="p-6 space-y-3 animate-pulse">
                <div className="h-6 w-full rounded bg-slate-100" />
                <div className="h-10 w-full rounded bg-slate-100" />
                <div className="h-10 w-full rounded bg-slate-100" />
              </div>
            ) : !calendarData || calendarData.members.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                No active team members found for this calendar filter.
              </div>
            ) : (
              <table className="w-full border-collapse text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                  <tr>
                    <th className="sticky left-0 z-10 min-w-[180px] border-r border-slate-200 bg-slate-50 px-4 py-3 font-semibold">
                      Team Member
                    </th>
                    {calendarData.dates.map((d) => {
                      const hdr = formatDayColumnHeader(d);
                      const isToday = d === data.todayInTz;
                      const dayHols =
                        calendarData.holidaysInRange.find((h) => h.date === d)
                          ?.holidays || [];
                      return (
                        <th
                          key={d}
                          className={`min-w-[104px] px-2.5 py-2.5 text-center font-medium ${
                            dayHols.length > 0
                              ? 'bg-sky-50/80 text-sky-950'
                              : isToday
                              ? 'bg-blue-50/70 text-blue-900'
                              : ''
                          }`}
                        >
                          <div>{hdr.weekday}</div>
                          <div className="font-mono text-[11px] text-slate-500 tabular-nums">
                            {calMode === 'week' ? d : `${hdr.day} ${hdr.month}`}
                          </div>
                          {dayHols.length > 0 && (
                            <div
                              title={dayHols.map((h) => h.name).join(', ')}
                              className="mt-0.5 truncate max-w-[115px] mx-auto text-[10px] font-semibold text-sky-700"
                            >
                              Holiday · {dayHols[0].name}
                            </div>
                          )}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {calendarData.members.map((member) => (
                    <tr key={member.userId} className="hover:bg-slate-50/60">
                      <td className="sticky left-0 z-10 border-r border-slate-200 bg-white px-4 py-3 font-medium text-slate-900">
                        <div>{member.name}</div>
                        <div className="font-mono text-[10px] text-slate-400">
                          {member.role}
                        </div>
                      </td>
                      {member.days.map((day) => {
                        let cellBg = 'bg-white text-slate-400';
                        let cellText = '—';
                        if (day.classification === 'work_recorded') {
                          cellBg = 'bg-emerald-50/80 text-emerald-900 font-medium';
                          const countLabel =
                            day.workEntryCount > 0
                              ? `${day.workEntryCount} ${
                                  day.workEntryCount === 1 ? 'entry' : 'entries'
                                }`
                              : 'Work Recorded';
                          cellText =
                            day.holidays.length > 0
                              ? `${countLabel} · Hol`
                              : countLabel;
                        } else if (day.classification === 'holiday') {
                          cellBg = 'bg-sky-50 text-sky-900 font-medium';
                          cellText = day.holidays[0]?.name || 'Holiday';
                        } else if (day.classification === 'leave') {
                          cellBg = 'bg-indigo-50 text-indigo-900 font-medium';
                          const lv = day.leaves[0];
                          cellText =
                            lv?.durationType === 'Half Day'
                              ? `Half (${lv.halfDayPeriod || 'Leave'})`
                              : lv?.isMaskedForPrivacy
                              ? 'On Leave'
                              : lv?.leaveType || 'Leave';
                        } else if (day.classification === 'non_working_day') {
                          cellBg = 'bg-slate-100/80 text-slate-400';
                          cellText = 'Weekend';
                        }

                        return (
                          <td
                            key={day.date}
                            title={`${member.name} · ${day.date}: ${day.label}${
                              day.holidays.length > 0
                                ? ` (Holiday: ${day.holidays.map((h) => h.name).join(', ')})`
                                : ''
                            }`}
                            className={`border-l border-slate-100 px-2 py-2.5 text-center ${cellBg}`}
                          >
                            <span className="block truncate max-w-[115px] mx-auto">
                              {cellText}
                            </span>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* SUBTAB 2: HOLIDAYS                                                */}
      {/* ================================================================= */}
      {subTab === 'holidays' && (
        <div className="space-y-4">
          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex flex-wrap items-center gap-2.5">
              <input
                type="number"
                aria-label="Filter holidays by year"
                value={holYearFilter}
                onChange={(e) => setHolYearFilter(e.target.value)}
                placeholder="Year (YYYY)"
                className="w-28 rounded-lg border border-slate-300 px-3 py-1.5 font-mono text-xs"
              />
              <select
                aria-label="Filter holidays by scope"
                value={holScopeFilter}
                onChange={(e) => setHolScopeFilter(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
              >
                <option value="">All Scopes</option>
                <option value="Global">Global</option>
                <option value="Project">Project-Specific</option>
              </select>
            </div>

            {canManageAnyHoliday && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleDownloadHolidayTemplate()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>CSV Template</span>
                </button>

                <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50">
                  <Upload className="h-3.5 w-3.5" />
                  <span>Import CSV / XLSX</span>
                  <input
                    type="file"
                    accept=".csv,.xlsx"
                    className="sr-only"
                    onChange={(e) => void handleUploadHolidayFile(e)}
                  />
                </label>

                <button
                  type="button"
                  onClick={openNewHoliday}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-800"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add Holiday</span>
                </button>
              </div>
            )}
          </div>

          {/* Add/Edit Holiday Form */}
          {showHolidayForm && canManageAnyHoliday && (
            <form
              onSubmit={handleSaveHoliday}
              className="rounded-xl border border-slate-300 bg-white p-6 space-y-4"
            >
              <div className="flex items-center justify-between">
                <h2 className="font-display text-base font-semibold text-slate-900">
                  {editingHoliday ? 'Edit Holiday' : 'Add Holiday'}
                </h2>
                <button
                  type="button"
                  onClick={() => setShowHolidayForm(false)}
                  className="rounded p-1 text-slate-400 hover:bg-slate-100"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Holiday Name *
                  </label>
                  <input
                    type="text"
                    required
                    minLength={2}
                    value={holName}
                    onChange={(e) => setHolName(e.target.value)}
                    placeholder="e.g., Republic Day"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Start Date *
                  </label>
                  <input
                    type="date"
                    required
                    value={holStart}
                    onChange={(e) => {
                      setHolStart(e.target.value);
                      if (!holEnd || holEnd < e.target.value) {
                        setHolEnd(e.target.value);
                      }
                    }}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    End Date *
                  </label>
                  <input
                    type="date"
                    required
                    min={holStart}
                    value={holEnd}
                    onChange={(e) => setHolEnd(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Holiday Type *
                  </label>
                  <select
                    value={holType}
                    onChange={(e) => setHolType(e.target.value as HolidayType)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                  >
                    {HOLIDAY_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Scope *
                  </label>
                  <select
                    value={holScope}
                    disabled={!isSuperAdmin}
                    onChange={(e) =>
                      setHolScope(e.target.value as HolidayScope)
                    }
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm disabled:bg-slate-100"
                  >
                    {isSuperAdmin && (
                      <option value="Global">Global (All Projects)</option>
                    )}
                    <option value="Project">Project-Specific</option>
                  </select>
                </div>

                <div className="flex items-end pb-2">
                  <label className="inline-flex items-center gap-2 text-xs text-slate-700">
                    <input
                      type="checkbox"
                      checked={holRecurring}
                      onChange={(e) => setHolRecurring(e.target.checked)}
                      className="rounded border-slate-300 accent-blue-700"
                    />
                    <span>Repeats annually</span>
                  </label>
                </div>

                {holScope === 'Project' && (
                  <div className="sm:col-span-3">
                    <span className="block text-xs font-medium text-slate-700 mb-1.5">
                      Applicable Projects *
                    </span>
                    <div className="flex flex-wrap gap-2">
                      {manageableProjects.map((p) => {
                        const checked = holProjectIds.includes(p.projectId);
                        return (
                          <button
                            key={p.projectId}
                            type="button"
                            onClick={() => toggleHolidayProject(p.projectId)}
                            className={`rounded-md border px-3 py-1.5 text-xs font-medium ${
                              checked
                                ? 'border-blue-700 bg-blue-50 text-blue-800'
                                : 'border-slate-300 bg-white text-slate-600'
                            }`}
                          >
                            {p.name}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="sm:col-span-3">
                  <label className="block text-xs font-medium text-slate-700">
                    Description / Notes
                  </label>
                  <input
                    type="text"
                    value={holDesc}
                    onChange={(e) => setHolDesc(e.target.value)}
                    placeholder="Optional holiday description..."
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowHolidayForm(false)}
                  className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-60"
                >
                  {busy
                    ? 'Saving...'
                    : editingHoliday
                    ? 'Update Holiday'
                    : 'Save Holiday'}
                </button>
              </div>
            </form>
          )}

          {/* Import Validation Preview */}
          {showImportPanel && importSummary && (
            <section className="rounded-xl border border-slate-300 bg-white p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-base font-semibold text-slate-900">
                    Bulk Holiday Import Preview ({importFileName})
                  </h2>
                  <p className="mt-0.5 font-mono text-xs text-slate-600 tabular-nums">
                    {importSummary.totalRows} total ·{' '}
                    <span className="text-emerald-700">
                      {importSummary.validCount} valid
                    </span>{' '}
                    ·{' '}
                    <span className="text-red-700">
                      {importSummary.invalidCount} invalid
                    </span>{' '}
                    ·{' '}
                    <span className="text-amber-700">
                      {importSummary.duplicateCount} duplicate ·{' '}
                      {importSummary.overlapCount} overlap
                    </span>
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setShowImportPanel(false);
                      setImportPreviews([]);
                      setImportSummary(null);
                    }}
                    className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Discard
                  </button>
                  <button
                    type="button"
                    disabled={busy || importSummary.validCount === 0}
                    onClick={() => void handleConfirmImport()}
                    className="rounded-lg bg-emerald-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                  >
                    {busy
                      ? 'Importing...'
                      : `Confirm Import (${importSummary.validCount} Valid)`}
                  </button>
                </div>
              </div>

              <div className="overflow-x-auto rounded-lg border border-slate-200">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-slate-500">
                    <tr>
                      <th className="px-3 py-2 font-medium">Row</th>
                      <th className="px-3 py-2 font-medium">Holiday Name</th>
                      <th className="px-3 py-2 font-medium">Dates</th>
                      <th className="px-3 py-2 font-medium">Scope / Project</th>
                      <th className="px-3 py-2 font-medium">Validation Status</th>
                      <th className="px-3 py-2 font-medium">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {importPreviews.map((r) => (
                      <tr key={r.rowNumber} className="hover:bg-slate-50">
                        <td className="px-3 py-2 font-mono text-slate-500 tabular-nums">
                          {r.rowNumber}
                        </td>
                        <td className="px-3 py-2 font-medium text-slate-900">
                          {r.name || '—'}
                        </td>
                        <td className="px-3 py-2 font-mono text-slate-700 tabular-nums whitespace-nowrap">
                          {r.startDate} to {r.endDate}
                        </td>
                        <td className="px-3 py-2 text-slate-600">
                          {r.scope}
                          {r.applicableProject ? ` · ${r.applicableProject}` : ''}
                        </td>
                        <td className="px-3 py-2">
                          <StatusText status={r.status} />
                        </td>
                        <td className="px-3 py-2 text-red-700">
                          {r.errors.length > 0 ? r.errors.join('; ') : 'Ready'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* Holidays Table */}
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            {filteredHolidays.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                No holidays recorded matching the current filter.
              </div>
            ) : (
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs text-slate-500">
                  <tr>
                    <th className="px-4 py-3 font-medium">Dates</th>
                    <th className="px-4 py-3 font-medium">Holiday Name</th>
                    <th className="px-4 py-3 font-medium">Type</th>
                    <th className="px-4 py-3 font-medium">Scope</th>
                    <th className="px-4 py-3 font-medium">Description</th>
                    {canManageAnyHoliday && (
                      <th className="px-4 py-3 font-medium">Actions</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredHolidays.map((h) => {
                    const editable = canModifyHolidayRecord(h);
                    return (
                      <tr key={h.holidayId} className="hover:bg-slate-50">
                        <td className="px-4 py-3 font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                          {h.startDate === h.endDate
                            ? h.startDate
                            : `${h.startDate} to ${h.endDate}`}
                          {h.recurringAnnually && (
                            <span className="ml-1.5 text-[11px] text-slate-400">
                              (Annual)
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 font-medium text-slate-900">
                          {h.name}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-600">
                          <StatusText status={h.holidayType} />
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-600">
                          {h.scope === 'Global'
                            ? 'Global (All Projects)'
                            : h.projectIds
                                .map((pid) => projectMap.get(pid)?.name || pid)
                                .join(', ')}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-600 max-w-xs">
                          {h.description || '—'}
                        </td>
                        {canManageAnyHoliday && (
                          <td className="px-4 py-3 whitespace-nowrap">
                            {editable ? (
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => openEditHoliday(h)}
                                  className="rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                                  title="Edit holiday"
                                >
                                  <Edit3 className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDeleteHolidayTarget(h)}
                                  className="rounded p-1.5 text-slate-500 hover:bg-red-50 hover:text-red-700"
                                  title="Delete holiday"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            ) : (
                              <span className="text-xs text-slate-400">—</span>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {data.holidayImports.length > 0 && canManageAnyHoliday && (
            <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2">
              <h2 className="font-display text-xs font-semibold uppercase tracking-wider text-slate-500">
                Recent Bulk Holiday Imports
              </h2>
              <div className="divide-y divide-slate-100 text-xs">
                {data.holidayImports.slice(0, 8).map((imp) => (
                  <div
                    key={imp.importId}
                    className="flex flex-wrap items-center justify-between gap-2 py-2"
                  >
                    <div>
                      <span className="font-medium text-slate-900">
                        {imp.fileName}
                      </span>
                      <span className="ml-2 font-mono text-[11px] uppercase text-slate-400">
                        {imp.fileType}
                      </span>
                    </div>
                    <div className="font-mono text-slate-600 tabular-nums">
                      {imp.importedCount} imported · {imp.skippedCount} skipped ·{' '}
                      {imp.actorEmail}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* SUBTAB 3: LEAVES                                                  */}
      {/* ================================================================= */}
      {subTab === 'leaves' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
            <div className="flex flex-wrap items-center gap-2.5">
              <select
                aria-label="Filter leaves by status"
                value={leaveStatusFilter}
                onChange={(e) => setLeaveStatusFilter(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
              >
                <option value="">All Statuses</option>
                <option value="Recorded">Recorded</option>
                <option value="Cancelled">Cancelled</option>
              </select>

              <select
                aria-label="Filter leaves by team member"
                value={leaveMemberFilter}
                onChange={(e) => setLeaveMemberFilter(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
              >
                <option value="">All Visible Members</option>
                {data.users.map((u) => (
                  <option key={u.userId} value={u.userId}>
                    {u.name}
                  </option>
                ))}
              </select>
            </div>

            {canManageAnyLeave && (
              <button
                type="button"
                onClick={openNewLeave}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-800"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Record Team Leave</span>
              </button>
            )}
          </div>

          {!canManageAnyLeave && (
            <p className="text-xs text-slate-500 px-1">
              For privacy, peer leave reasons and detailed categories are masked on the shared team schedule. Your own leave details remain visible.
            </p>
          )}

          {showLeaveForm && canManageAnyLeave && (
            <form
              onSubmit={handleSaveLeave}
              className="rounded-xl border border-slate-300 bg-white p-6 space-y-4"
            >
              <div className="flex items-center justify-between">
                <h2 className="font-display text-base font-semibold text-slate-900">
                  {editingLeave ? 'Edit Leave Record' : 'Record Team Member Leave'}
                </h2>
                <button
                  type="button"
                  onClick={() => setShowLeaveForm(false)}
                  className="rounded p-1 text-slate-400 hover:bg-slate-100"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Team Member *
                  </label>
                  <select
                    required
                    disabled={!!editingLeave}
                    value={leaveUserId}
                    onChange={(e) => setLeaveUserId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm disabled:bg-slate-100"
                  >
                    {eligibleLeaveUsers.map((u) => (
                      <option key={u.userId} value={u.userId}>
                        {u.name} ({u.role})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Duration Type *
                  </label>
                  <select
                    value={leaveDuration}
                    onChange={(e) => {
                      const next = e.target.value as LeaveDurationType;
                      setLeaveDuration(next);
                      if (next === 'Half Day') setLeaveEnd(leaveStart);
                    }}
                    className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                  >
                    <option value="Full Day">Full Day</option>
                    <option value="Half Day">Half Day</option>
                  </select>
                </div>

                {leaveDuration === 'Half Day' ? (
                  <div>
                    <label className="block text-xs font-medium text-slate-700">
                      Half-Day Period *
                    </label>
                    <select
                      value={leaveHalfPeriod}
                      onChange={(e) =>
                        setLeaveHalfPeriod(e.target.value as HalfDayPeriod)
                      }
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      <option value="Morning">Morning</option>
                      <option value="Afternoon">Afternoon</option>
                    </select>
                  </div>
                ) : (
                  <div>
                    <label className="block text-xs font-medium text-slate-700">
                      Leave Type *
                    </label>
                    <select
                      value={leaveType}
                      onChange={(e) => setLeaveType(e.target.value as LeaveType)}
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      {LEAVE_TYPES.map((lt) => (
                        <option key={lt} value={lt}>
                          {lt}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Start Date *
                  </label>
                  <input
                    type="date"
                    required
                    value={leaveStart}
                    onChange={(e) => {
                      setLeaveStart(e.target.value);
                      if (
                        leaveDuration === 'Half Day' ||
                        leaveEnd < e.target.value
                      ) {
                        setLeaveEnd(e.target.value);
                      }
                    }}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm"
                  />
                </div>

                {leaveDuration === 'Full Day' ? (
                  <div>
                    <label className="block text-xs font-medium text-slate-700">
                      End Date *
                    </label>
                    <input
                      type="date"
                      required
                      min={leaveStart}
                      value={leaveEnd}
                      onChange={(e) => setLeaveEnd(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm"
                    />
                  </div>
                ) : (
                  <div>
                    <label className="block text-xs font-medium text-slate-700">
                      Leave Type *
                    </label>
                    <select
                      value={leaveType}
                      onChange={(e) => setLeaveType(e.target.value as LeaveType)}
                      className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      {LEAVE_TYPES.map((lt) => (
                        <option key={lt} value={lt}>
                          {lt}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Reason / Notes (Optional)
                  </label>
                  <input
                    type="text"
                    value={leaveReason}
                    onChange={(e) => setLeaveReason(e.target.value)}
                    placeholder="Private note visible to Admins & member..."
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowLeaveForm(false)}
                  className="rounded-lg border border-slate-300 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-60"
                >
                  {busy
                    ? 'Saving...'
                    : editingLeave
                    ? 'Update Leave'
                    : 'Save Leave Record'}
                </button>
              </div>
            </form>
          )}

          {/* Leaves Table */}
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            {filteredLeaves.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                No leave records match your filter.
              </div>
            ) : (
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs text-slate-500">
                  <tr>
                    <th className="px-4 py-3 font-medium">Dates</th>
                    <th className="px-4 py-3 font-medium">Team Member</th>
                    <th className="px-4 py-3 font-medium">Duration</th>
                    <th className="px-4 py-3 font-medium">Leave Type</th>
                    <th className="px-4 py-3 font-medium">Notes</th>
                    <th className="px-4 py-3 font-medium">Status</th>
                    {canManageAnyLeave && (
                      <th className="px-4 py-3 font-medium">Actions</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredLeaves.map((l) => {
                    const editable = canModifyLeaveRecord(l);
                    return (
                      <tr key={l.leaveId} className="hover:bg-slate-50">
                        <td className="px-4 py-3 font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                          {l.startDate === l.endDate
                            ? l.startDate
                            : `${l.startDate} to ${l.endDate}`}
                        </td>
                        <td className="px-4 py-3 text-xs font-medium text-slate-900">
                          {userMap.get(l.userId)?.name || l.userId}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-700">
                          {l.durationType === 'Half Day'
                            ? `Half Day (${l.halfDayPeriod || '—'})`
                            : 'Full Day'}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-700">
                          {l.isMaskedForPrivacy ? 'On Leave' : l.leaveType}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-500 max-w-xs">
                          {l.isMaskedForPrivacy
                            ? 'Protected for privacy'
                            : l.reason || '—'}
                        </td>
                        <td className="px-4 py-3">
                          <StatusText status={l.status} />
                        </td>
                        {canManageAnyLeave && (
                          <td className="px-4 py-3 whitespace-nowrap">
                            {editable ? (
                              <div className="flex items-center gap-2 text-xs">
                                <button
                                  type="button"
                                  onClick={() => openEditLeave(l)}
                                  className="text-blue-700 hover:underline"
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    void handleToggleLeaveCancelled(l)
                                  }
                                  className="text-slate-600 hover:underline"
                                >
                                  {l.status === 'Cancelled'
                                    ? 'Restore'
                                    : 'Cancel'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDeleteLeaveTarget(l)}
                                  className="text-red-700 hover:underline"
                                >
                                  Delete
                                </button>
                              </div>
                            ) : (
                              <span className="text-xs text-slate-400">—</span>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={!!deleteHolidayTarget}
        title="Delete Holiday"
        description={`Remove holiday "${deleteHolidayTarget?.name}" (${deleteHolidayTarget?.startDate})?`}
        confirmLabel="Delete Holiday"
        tone="danger"
        busy={busy}
        onConfirm={handleConfirmDeleteHoliday}
        onCancel={() => setDeleteHolidayTarget(null)}
      />

      <ConfirmDialog
        open={!!deleteLeaveTarget}
        title="Delete Leave Record"
        description={`Permanently delete leave record for ${
          deleteLeaveTarget
            ? userMap.get(deleteLeaveTarget.userId)?.name ||
              deleteLeaveTarget.userId
            : ''
        }?`}
        confirmLabel="Delete"
        tone="danger"
        busy={busy}
        onConfirm={handleConfirmDeleteLeave}
        onCancel={() => setDeleteLeaveTarget(null)}
      />
    </div>
  );
};
