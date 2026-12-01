import React, { useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Edit3,
  ExternalLink,
  FolderKanban,
  KeyRound,
  LogOut,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type { FieldValue, WorkEntry } from '../types';
import {
  getHolidaysForDate,
  getLeavesForUserOnDate,
  getWorkingWeekDates,
  isWeekendDate,
} from '../../shared/workCalendar';
import {
  apiRequest,
  getEntryFieldsFromBootstrap,
  isHttpUrl,
  revokeOtherSessions,
  shiftIsoDate,
  updateProfilePassword,
  type BootstrapPayload,
} from '../lib/api';
import { ConfirmDialog } from './ConfirmDialog';
import {
  DynamicWorkForm,
  type DynamicWorkSubmitExtra,
} from './DynamicWorkForm';
import { StatusText } from './StatusText';

export type MemberTab =
  | 'my-work'
  | 'my-projects'
  | 'my-history'
  | 'calendar'
  | 'reports'
  | 'team-overview'
  | 'profile';

export interface MemberViewProps {
  data: BootstrapPayload;
  activeProjectId: string;
  onSelectProjectContext: (projectId: string) => void;
  selectedDate: string;
  onSelectDate: (date: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (tone: 'success' | 'error' | 'info', message: string) => void;
  isPreviewMode: boolean;
  quickAddNonce?: number;
}

function renderFieldDisplayValue(val: FieldValue | undefined): string {
  if (val === undefined || val === null || val === '') return '—';
  if (Array.isArray(val)) return val.length > 0 ? val.join(', ') : '—';
  if (typeof val === 'boolean') return val ? 'Yes' : 'No';
  return String(val);
}

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function formatShortDayHeader(dateStr: string): { weekday: string; dayNum: string; monthShort: string } {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const weekday = WEEKDAY_SHORT[dt.getUTCDay()];
  const monthShort = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'short',
  }).format(dt);
  return {
    weekday,
    dayNum: String(d).padStart(2, '0'),
    monthShort,
  };
}

// =============================================================================
// SCREEN 1: MY WORK (Interactive Week Strip, Breakdown, Carry Forward & Logging)
// =============================================================================
export const MyWorkScreen: React.FC<MemberViewProps> = ({
  data,
  activeProjectId,
  selectedDate,
  onSelectDate,
  onRefresh,
  onToast,
  isPreviewMode,
  quickAddNonce = 0,
}) => {
  const activeDate = selectedDate || data.todayInTz;

  const [previewEntries, setPreviewEntries] = useState<WorkEntry[]>([]);

  const myAllEntries = isPreviewMode
    ? previewEntries
    : data.workEntries.filter((w) => w.userId === data.currentUser.userId);

  const dayEntries = useMemo(
    () =>
      myAllEntries.filter(
        (w) =>
          w.workDate === activeDate &&
          (!activeProjectId || w.projectId === activeProjectId)
      ),
    [myAllEntries, activeDate, activeProjectId]
  );

  const totalDayEntriesCount = useMemo(
    () => myAllEntries.filter((w) => w.workDate === activeDate).length,
    [myAllEntries, activeDate]
  );

  const [showForm, setShowForm] = useState(false);
  const [editingEntry, setEditingEntry] = useState<WorkEntry | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WorkEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (quickAddNonce > 0) {
      setEditingEntry(null);
      setShowForm(true);
      setError(null);
    }
  }, [quickAddNonce]);

  const projectMap = useMemo(
    () => new Map(data.projects.map((p) => [p.projectId, p.name])),
    [data.projects]
  );
  const sprintMap = useMemo(
    () => new Map(data.sprints.map((s) => [s.sprintId, s.name])),
    [data.sprints]
  );

  // Build authoritative Monday–Friday working week strip
  const weekDays = useMemo(() => {
    const monFriDates = getWorkingWeekDates(activeDate);

    return monFriDates.map((dateStr) => {
      const count = myAllEntries.filter(
        (w) =>
          w.workDate === dateStr &&
          (!activeProjectId || w.projectId === activeProjectId)
      ).length;
      const isFuture = dateStr > data.todayInTz;
      const holidaysOnDay = getHolidaysForDate(
        data.holidays,
        dateStr,
        activeProjectId || undefined
      );
      const leavesOnDay = getLeavesForUserOnDate(
        data.leaves,
        data.currentUser.userId,
        dateStr
      );
      return {
        dateStr,
        ...formatShortDayHeader(dateStr),
        count,
        isFuture,
        isToday: dateStr === data.todayInTz,
        holidayName: holidaysOnDay[0]?.name || '',
        hasLeave: leavesOnDay.length > 0,
      };
    });
  }, [
    activeDate,
    data.currentUser.userId,
    data.todayInTz,
    data.holidays,
    data.leaves,
    myAllEntries,
    activeProjectId,
  ]);

  // Day status distribution metrics
  const dayStats = useMemo(() => {
    const total = dayEntries.length;
    const completed = dayEntries.filter((e) => e.semanticStatus === 'completed').length;
    const inProgress = dayEntries.filter((e) => e.semanticStatus === 'in_progress').length;
    const blocked = dayEntries.filter((e) => e.semanticStatus === 'blocked').length;
    return { total, completed, inProgress, blocked };
  }, [dayEntries]);

  const activeDateIsWeekend = isWeekendDate(activeDate);
  const activeDateHolidays = useMemo(
    () =>
      getHolidaysForDate(
        data.holidays,
        activeDate,
        activeProjectId || undefined
      ),
    [data.holidays, activeDate, activeProjectId]
  );
  const activeDateLeaves = useMemo(
    () =>
      getLeavesForUserOnDate(
        data.leaves,
        data.currentUser.userId,
        activeDate
      ),
    [data.leaves, data.currentUser.userId, activeDate]
  );

  const handleSaveWork = async (
    projectId: string,
    fieldValues: Record<string, FieldValue>,
    relatedWorkId?: string,
    extra?: DynamicWorkSubmitExtra
  ) => {
    const targetWorkDate = extra?.workDate || activeDate;
    setError(null);

    if (isPreviewMode) {
      const cfg = data.projectConfigs[projectId] || {
        version: data.systemSettings.activeConfigVersion,
        fields: data.workFieldDefinitions,
        options: data.workFieldOptions,
      };
      const summaryField = cfg.fields.find((f) => f.systemRole === 'summary');
      const catField = cfg.fields.find((f) => f.systemRole === 'category');
      const statusField = cfg.fields.find((f) => f.systemRole === 'status');
      const sprintField = cfg.fields.find((f) => f.systemRole === 'sprint');
      const adoField = cfg.fields.find((f) => f.systemRole === 'ado_ref');

      const statusVal = statusField
        ? String(fieldValues[statusField.fieldId] || 'Completed')
        : 'Completed';
      const opt = cfg.options.find(
        (o) =>
          statusField && o.fieldId === statusField.fieldId && o.value === statusVal
      );

      const nowIso = new Date().toISOString();
      const sim: WorkEntry = {
        workId: editingEntry
          ? editingEntry.workId
          : `PRV-${previewEntries.length + 1}`,
        projectId,
        userId: data.currentUser.userId,
        workDate: targetWorkDate,
        configVersion: cfg.version,
        fieldValues,
        summary: summaryField
          ? String(fieldValues[summaryField.fieldId] || 'Preview Entry')
          : 'Preview Entry',
        category: catField
          ? String(fieldValues[catField.fieldId] || 'Development')
          : 'Development',
        status: statusVal,
        semanticStatus: opt?.semanticStatus || 'completed',
        sprintId: sprintField
          ? String(fieldValues[sprintField.fieldId] || '') || undefined
          : undefined,
        adoReference: adoField
          ? String(fieldValues[adoField.fieldId] || '') || undefined
          : undefined,
        relatedWorkId,
        createdBy: data.currentUser.email,
        createdByUserId: data.currentUser.userId,
        createdByRole: data.currentUser.role,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      setPreviewEntries((prev) =>
        editingEntry
          ? prev.map((p) => (p.workId === editingEntry.workId ? sim : p))
          : [sim, ...prev]
      );
      if (!extra?.addAnother) {
        setShowForm(false);
      }
      setEditingEntry(null);
      onToast(
        'info',
        'Preview Mode: Work form validated locally (not saved to production).'
      );
      return;
    }

    setBusy(true);
    try {
      if (editingEntry) {
        await apiRequest(`/api/work-entries/${editingEntry.workId}`, {
          method: 'PATCH',
          body: JSON.stringify({
            workDate: targetWorkDate,
            fieldValues,
            relatedWorkId: relatedWorkId || null,
            historicalCorrectionReason: extra?.historicalCorrectionReason,
            holidayExceptionReason: extra?.holidayExceptionReason,
          }),
        });
        onToast('success', 'Work entry updated.');
      } else {
        await apiRequest('/api/work-entries', {
          method: 'POST',
          body: JSON.stringify({
            projectId,
            workDate: targetWorkDate,
            fieldValues,
            relatedWorkId,
            historicalCorrectionReason: extra?.historicalCorrectionReason,
            holidayExceptionReason: extra?.holidayExceptionReason,
            idempotencyKey: extra?.idempotencyKey,
          }),
        });
        onToast('success', 'Work entry saved.');
      }
      if (targetWorkDate !== activeDate) {
        onSelectDate(targetWorkDate);
      }
      if (!extra?.addAnother) {
        setShowForm(false);
      }
      setEditingEntry(null);
      await onRefresh();
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to save work entry';
      setError(msg);
      onToast('error', msg);
      throw err;
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteEntry = async () => {
    if (!deleteTarget) return;
    if (isPreviewMode) {
      setPreviewEntries((prev) =>
        prev.filter((p) => p.workId !== deleteTarget.workId)
      );
      setDeleteTarget(null);
      onToast('info', 'Preview entry removed.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await apiRequest(`/api/work-entries/${deleteTarget.workId}`, {
        method: 'DELETE',
      });
      setDeleteTarget(null);
      onToast('success', 'Work entry deleted.');
      await onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete entry';
      setError(msg);
      onToast('error', msg);
      setDeleteTarget(null);
    } finally {
      setBusy(false);
    }
  };

  const nextWeekDate = shiftIsoDate(activeDate, 7);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <p className="text-xs text-slate-500">
            <span className="font-mono tabular-nums">{activeDate}</span> ·{' '}
            {data.systemSettings.timezone} ·{' '}
            {activeProjectId
              ? projectMap.get(activeProjectId) || activeProjectId
              : 'All Assigned Projects'}
          </p>
          <h1 className="mt-1 font-display text-2xl font-bold tracking-tight text-slate-900">
            My Work
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <input
            type="date"
            aria-label="Work date"
            max={data.todayInTz}
            value={activeDate}
            onChange={(e) => {
              onSelectDate(e.target.value);
              setShowForm(false);
              setEditingEntry(null);
            }}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-800"
          />

          <button
            type="button"
            onClick={() => {
              setEditingEntry(null);
              setShowForm(true);
              setError(null);
            }}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white shadow-xs transition-colors hover:bg-blue-800 whitespace-nowrap shrink-0"
          >
            <Plus className="h-4 w-4" />
            <span>Add Work</span>
          </button>
        </div>
      </div>

      {/* Interactive Monday–Friday Working Week Navigator Strip */}
      <section className="rounded-xl border border-slate-200 bg-white p-3.5 shadow-xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="flex items-center gap-2 text-xs text-slate-600">
            <Calendar className="h-3.5 w-3.5 text-slate-400" />
            <span className="font-medium text-slate-800">
              Working Week (Mon–Fri)
            </span>
            <span className="font-mono text-[11px] text-slate-400 tabular-nums">
              {weekDays[0]?.dateStr} — {weekDays[4]?.dateStr}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                onSelectDate(shiftIsoDate(activeDate, -7));
                setShowForm(false);
                setEditingEntry(null);
              }}
              className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50"
              title="Previous week"
              aria-label="Previous week"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                onSelectDate(data.todayInTz);
                setShowForm(false);
                setEditingEntry(null);
              }}
              disabled={activeDate === data.todayInTz}
              className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              Today
            </button>
            <button
              type="button"
              disabled={nextWeekDate > data.todayInTz}
              onClick={() => {
                onSelectDate(
                  nextWeekDate > data.todayInTz ? data.todayInTz : nextWeekDate
                );
                setShowForm(false);
                setEditingEntry(null);
              }}
              className="rounded-md border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50 disabled:opacity-40"
              title="Next week"
              aria-label="Next week"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="grid grid-cols-5 gap-2">
          {weekDays.map((day) => {
            const isSelected = day.dateStr === activeDate;
            return (
              <button
                key={day.dateStr}
                type="button"
                disabled={day.isFuture}
                onClick={() => {
                  onSelectDate(day.dateStr);
                  setShowForm(false);
                  setEditingEntry(null);
                }}
                className={`rounded-lg border px-2.5 py-2 text-left transition-colors ${
                  isSelected
                    ? 'border-blue-700 bg-blue-50/80 text-slate-900'
                    : day.isFuture
                    ? 'border-slate-100 bg-slate-50/50 text-slate-300 cursor-not-allowed'
                    : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50'
                }`}
              >
                <div className="flex items-center justify-between text-[11px]">
                  <span
                    className={`font-medium ${
                      day.isToday ? 'text-blue-700' : 'text-slate-500'
                    }`}
                  >
                    {day.weekday}
                  </span>
                  {day.holidayName ? (
                    <span
                      title={day.holidayName}
                      className="font-mono text-[10px] font-semibold text-sky-700"
                    >
                      Hol
                    </span>
                  ) : day.hasLeave ? (
                    <span className="font-mono text-[10px] font-semibold text-indigo-700">
                      Leave
                    </span>
                  ) : null}
                </div>
                <div className="mt-1 flex items-baseline justify-between">
                  <span className="font-mono text-sm font-semibold tabular-nums">
                    {day.dayNum}
                  </span>
                  <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                    {day.count > 0 ? `${day.count}` : '—'}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Day Activity Summary */}
      <div className="rounded-xl border border-slate-200 bg-white px-5 py-3.5 shadow-xs space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-4 text-sm">
          <span className="text-xs font-medium text-slate-600">
            Entries for <span className="font-mono text-slate-900">{activeDate}</span>
          </span>
          <div className="flex flex-wrap items-center gap-4 font-mono text-xs tabular-nums">
            <span className="text-slate-700">
              {totalDayEntriesCount} total
            </span>
            <span className="text-emerald-700">
              {dayStats.completed} completed
            </span>
            <span className="text-amber-700">
              {dayStats.inProgress} in progress
            </span>
            <span className="text-red-700">
              {dayStats.blocked} blocked
            </span>
          </div>
        </div>

        {dayStats.total > 0 && (
          <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
            {dayStats.completed > 0 && (
              <div
                style={{ width: `${(dayStats.completed / dayStats.total) * 100}%` }}
                className="bg-emerald-600 transition-all"
              />
            )}
            {dayStats.inProgress > 0 && (
              <div
                style={{ width: `${(dayStats.inProgress / dayStats.total) * 100}%` }}
                className="bg-amber-500 transition-all"
              />
            )}
            {dayStats.blocked > 0 && (
              <div
                style={{ width: `${(dayStats.blocked / dayStats.total) * 100}%` }}
                className="bg-red-600 transition-all"
              />
            )}
          </div>
        )}
      </div>

      {activeDateIsWeekend && (
        <div className="rounded-lg border border-slate-200 bg-slate-100 px-4 py-2.5 text-xs text-slate-700">
          {activeDate} is a Weekend (Non-Working Day). You can still log or inspect work entries if needed.
        </div>
      )}

      {activeDateHolidays.length > 0 && (
        <div className="rounded-lg border border-sky-200 bg-sky-50 px-4 py-2.5 text-xs text-sky-900">
          Holiday on {activeDate}:{' '}
          <strong>
            {activeDateHolidays.map((h) => h.name).join(', ')}
          </strong>
          {data.currentUser.role === 'MEMBER' || isPreviewMode
            ? ' · Work logging is disabled on holidays.'
            : ' · Admin Holiday Work Exception reason required to log work.'}
        </div>
      )}

      {activeDateLeaves.length > 0 && (
        <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-2.5 text-xs text-indigo-900">
          Recorded leave on {activeDate}:{' '}
          <strong>
            {activeDateLeaves
              .map((l) =>
                l.durationType === 'Half Day'
                  ? `${l.leaveType} (${l.halfDayPeriod} Half Day)`
                  : l.leaveType
              )
              .join(', ')}
          </strong>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800"
        >
          {error}
        </div>
      )}

      {showForm && (
        <DynamicWorkForm
          projects={data.projects}
          initialProjectId={activeProjectId}
          initialWorkDate={activeDate}
          todayInTz={data.todayInTz}
          projectConfigs={data.projectConfigs}
          fallbackFields={data.workFieldDefinitions}
          fallbackOptions={data.workFieldOptions}
          sprints={data.sprints}
          holidays={data.holidays}
          currentUser={data.currentUser}
          memberMaxBackdateDays={data.systemSettings.memberMaxBackdateDays}
          allowAdminHistoricalCorrection={
            data.systemSettings.allowAdminHistoricalCorrection
          }
          initialEntry={editingEntry}
          relatedEntries={data.workEntries.filter(
            (w) => w.userId === data.currentUser.userId
          )}
          isPreviewMode={isPreviewMode}
          busy={busy}
          error={error}
          onSubmit={handleSaveWork}
          onCancel={() => {
            setShowForm(false);
            setEditingEntry(null);
          }}
        />
      )}

      {/* Day Entries */}
      <div className="space-y-3">
        {dayEntries.length === 0 ? (
          <div className="rounded-xl border border-slate-200 bg-white p-10 text-center shadow-xs">
            <p className="text-sm font-medium text-slate-700">
              No work entries recorded for {activeDate}
              {activeProjectId
                ? ` in ${projectMap.get(activeProjectId) || activeProjectId}`
                : ''}
              .
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Click “Add Work” to select a project and record your activity for {activeDate}.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white shadow-xs">
            {dayEntries.map((entry) => {
              const fields = getEntryFieldsFromBootstrap(data, entry);
              return (
                <div key={entry.workId} className="p-5 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="space-y-1 max-w-2xl">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                        <span className="font-mono">{entry.workId}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-semibold text-slate-700">
                          {projectMap.get(entry.projectId) || entry.projectId}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{entry.category}</span>
                        {entry.sprintId && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>
                              {sprintMap.get(entry.sprintId) || entry.sprintId}
                            </span>
                          </>
                        )}
                        {entry.adoReference && (
                          <>
                            <span aria-hidden="true">·</span>
                            {isHttpUrl(entry.adoReference) ? (
                              <a
                                href={entry.adoReference}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 font-mono text-blue-700 hover:underline"
                              >
                                <span>ADO Link</span>
                                <ExternalLink className="h-3 w-3" />
                              </a>
                            ) : (
                              <span className="font-mono text-slate-700">
                                {entry.adoReference}
                              </span>
                            )}
                          </>
                        )}
                      </div>
                      <p className="text-sm font-medium text-slate-900">
                        {entry.summary}
                      </p>
                    </div>

                    <div className="flex items-center gap-3 shrink-0">
                      {entry.isHolidayException && (
                        <span className="text-[11px] font-medium text-sky-700">
                          Holiday Exception
                        </span>
                      )}
                      {entry.isAdminAttributed && (
                        <span className="text-[11px] font-medium text-blue-700">
                          Logged by Admin
                        </span>
                      )}
                      <StatusText status={entry.status} />
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingEntry(entry);
                            setShowForm(true);
                          }}
                          className="rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                          title="Edit entry"
                        >
                          <Edit3 className="h-4 w-4" />
                        </button>
                        {(data.systemSettings.allowMemberEntryDeletion ||
                          isPreviewMode) && (
                          <button
                            type="button"
                            onClick={() => setDeleteTarget(entry)}
                            className="rounded p-1.5 text-slate-500 hover:bg-red-50 hover:text-red-700"
                            title="Delete entry"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="grid gap-x-6 gap-y-2 border-t border-slate-100 pt-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
                    {fields
                      .filter(
                        (f) =>
                          f.systemRole !== 'summary' &&
                          f.systemRole !== 'category' &&
                          f.systemRole !== 'status' &&
                          f.systemRole !== 'sprint' &&
                          f.systemRole !== 'ado_ref' &&
                          entry.fieldValues[f.fieldId] !== undefined &&
                          entry.fieldValues[f.fieldId] !== ''
                      )
                      .map((f) => (
                        <div key={f.fieldId}>
                          <span className="font-medium text-slate-500">
                            {f.label}:{' '}
                          </span>
                          <span className="text-slate-800">
                            {renderFieldDisplayValue(
                              entry.fieldValues[f.fieldId]
                            )}
                          </span>
                        </div>
                      ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete Work Entry"
        description={`Remove "${deleteTarget?.summary}" (${deleteTarget?.workId}) from ${activeDate}?`}
        confirmLabel="Delete"
        tone="danger"
        busy={busy}
        onConfirm={handleDeleteEntry}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
};

// =============================================================================
// SCREEN 3: MY HISTORY (Project-Aware + Copy to Today)
// =============================================================================
export const MyHistoryScreen: React.FC<MemberViewProps> = ({
  data,
  activeProjectId,
  onSelectDate,
}) => {
  const [search, setSearch] = useState('');
  const [dateFilter, setDateFilter] = useState('');
  const [projectFilter, setProjectFilter] = useState(activeProjectId);

  const projectMap = useMemo(
    () => new Map(data.projects.map((p) => [p.projectId, p.name])),
    [data.projects]
  );

  const myEntries = data.workEntries.filter(
    (w) => w.userId === data.currentUser.userId
  );

  const filtered = myEntries.filter((w) => {
    if (projectFilter && w.projectId !== projectFilter) return false;
    if (dateFilter && w.workDate !== dateFilter) return false;
    if (search) {
      const q = search.toLowerCase();
      const match =
        w.summary.toLowerCase().includes(q) ||
        w.category.toLowerCase().includes(q) ||
        (w.adoReference || '').toLowerCase().includes(q) ||
        Object.values(w.fieldValues).some((v) =>
          String(v).toLowerCase().includes(q)
        );
      if (!match) return false;
    }
    return true;
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            My History
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Historical work entries preserving original project associations,
            field configuration snapshots, ADO references, and submission states.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search work or ADO ref..."
              className="rounded-lg border border-slate-300 bg-white pl-8 pr-3 py-1.5 text-xs"
            />
          </div>
          <select
            aria-label="Filter history by project"
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
          >
            <option value="">All Projects</option>
            {data.projects.map((p) => (
              <option key={p.projectId} value={p.projectId}>
                {p.name}
              </option>
            ))}
          </select>
          <input
            type="date"
            value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value)}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-xs"
          />
          {dateFilter && (
            <button
              type="button"
              onClick={() => setDateFilter('')}
              className="text-xs font-medium text-blue-700 hover:underline"
            >
              Clear date
            </button>
          )}
        </div>
      </div>

      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-xs">
        {filtered.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">
            No historical work entries match your filter.
          </div>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50 text-xs text-slate-500">
              <tr>
                <th className="px-4 py-3 font-medium">Work Date</th>
                <th className="px-4 py-3 font-medium">Project</th>
                <th className="px-4 py-3 font-medium">Work Summary &amp; Fields</th>
                <th className="px-4 py-3 font-medium">Work Status</th>
                <th className="px-4 py-3 font-medium">ADO Reference</th>
                <th className="px-4 py-3 font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filtered.map((entry) => {
                const fields = getEntryFieldsFromBootstrap(data, entry);

                return (
                  <tr key={entry.workId} className="hover:bg-slate-50 align-top">
                    <td className="px-4 py-3 font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                      {entry.workDate}
                      <div className="text-[11px] text-slate-400">
                        v{entry.configVersion}
                        {entry.isAdminAttributed ? ' · By Admin' : ''}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-xs font-medium text-slate-800 whitespace-nowrap">
                      {projectMap.get(entry.projectId) || entry.projectId}
                    </td>
                    <td className="px-4 py-3 max-w-md space-y-1">
                      <div className="font-medium text-slate-900">
                        {entry.summary}
                      </div>
                      <div className="text-xs text-slate-500">
                        {entry.category}
                      </div>
                      <div className="space-y-0.5 text-xs text-slate-600">
                        {fields
                          .filter(
                            (f) =>
                              f.systemRole !== 'summary' &&
                              f.systemRole !== 'category' &&
                              f.systemRole !== 'status' &&
                              f.systemRole !== 'ado_ref' &&
                              entry.fieldValues[f.fieldId] !== undefined &&
                              entry.fieldValues[f.fieldId] !== ''
                          )
                          .map((f) => (
                            <div key={f.fieldId}>
                              <span className="text-slate-400">
                                {f.label}:{' '}
                              </span>
                              <span>
                                {renderFieldDisplayValue(
                                  entry.fieldValues[f.fieldId]
                                )}
                              </span>
                            </div>
                          ))}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <StatusText status={entry.status} />
                    </td>
                    <td className="px-4 py-3 text-xs whitespace-nowrap">
                      {entry.adoReference ? (
                        isHttpUrl(entry.adoReference) ? (
                          <a
                            href={entry.adoReference}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 font-mono text-blue-700 hover:underline"
                          >
                            <span>Open ADO</span>
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        ) : (
                          <span className="font-mono text-slate-700">
                            {entry.adoReference}
                          </span>
                        )
                      ) : (
                        <span className="text-slate-400">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => onSelectDate(entry.workDate)}
                        className="text-xs font-medium text-blue-700 hover:underline"
                      >
                        Open Date
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};

// =============================================================================
// SCREEN 4: TEAM OVERVIEW (Within Assigned Projects)
// =============================================================================
export const TeamOverviewScreen: React.FC<MemberViewProps> = ({
  data,
  activeProjectId,
}) => {
  const projectMap = useMemo(
    () => new Map(data.projects.map((p) => [p.projectId, p.name])),
    [data.projects]
  );
  const sprintMap = useMemo(
    () => new Map(data.sprints.map((s) => [s.sprintId, s.name])),
    [data.sprints]
  );

  return (
    <div className="space-y-6">
      <div className="border-b border-slate-200 pb-5">
        <p className="text-xs text-slate-500">
          <span className="font-mono tabular-nums">{data.todayInTz}</span> ·{' '}
          {data.systemSettings.timezone} ·{' '}
          {activeProjectId
            ? projectMap.get(activeProjectId) || activeProjectId
            : 'Assigned Projects'}
        </p>
        <h1 className="mt-1 font-display text-2xl font-bold tracking-tight text-slate-900">
          Team Overview
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Daily activity and submission readiness across teammates within your
          assigned projects.
        </p>
      </div>

      <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white shadow-xs">
        {data.teamDailyOverview.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            No teammates found in your assigned projects.
          </div>
        ) : (
          data.teamDailyOverview.map((member) => {
            const visibleSummaries = activeProjectId
              ? member.recentSummariesToday.filter(
                  (s) => s.projectId === activeProjectId
                )
              : member.recentSummariesToday;

            return (
              <div key={member.userId} className="p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <span className="font-display text-sm font-semibold text-slate-900">
                      {member.name}
                    </span>
                    <span className="ml-2 text-xs text-slate-500">
                      {visibleSummaries.length} work{' '}
                      {visibleSummaries.length === 1 ? 'entry' : 'entries'} today
                    </span>
                    {member.dayLabel && (
                      <span className="ml-2 text-xs text-slate-400">
                        · {member.dayLabel}
                      </span>
                    )}
                  </div>
                  <StatusText status={member.submissionStatusToday} />
                </div>

                {visibleSummaries.length > 0 && (
                  <ul className="space-y-1.5 border-t border-slate-100 pt-3">
                    {visibleSummaries.map((item) => (
                      <li
                        key={item.workId}
                        className="flex flex-wrap items-center justify-between gap-3 text-xs"
                      >
                        <div className="text-slate-800">
                          <span>{item.summary}</span>
                          <span className="ml-2 text-slate-400">
                            {projectMap.get(item.projectId) || item.projectId} ·{' '}
                            {item.category}
                            {item.sprintId
                              ? ` · ${sprintMap.get(item.sprintId) || item.sprintId}`
                              : ''}
                            {item.isAdminAttributed ? ' · Logged by Admin' : ''}
                          </span>
                        </div>
                        <StatusText status={item.status} />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

// =============================================================================
// SCREEN 5: PROFILE (Account, Persistent Sessions & Password Security)
// =============================================================================
export const MemberProfileScreen: React.FC<MemberViewProps> = ({
  data,
  onRefresh,
  onToast,
  isPreviewMode,
}) => {
  const { currentUser, systemSettings } = data;
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [busy, setBusy] = useState(false);

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isPreviewMode) {
      onToast('info', 'Password updates are disabled in Member Preview mode.');
      return;
    }
    setBusy(true);
    try {
      await updateProfilePassword({
        currentPassword: currentUser.hasPassword ? currentPassword : undefined,
        newPassword,
      });
      setCurrentPassword('');
      setNewPassword('');
      onToast(
        'success',
        currentUser.hasPassword
          ? 'Account password updated.'
          : 'Optional account password configured.'
      );
      await onRefresh();
    } catch (err) {
      onToast(
        'error',
        err instanceof Error ? err.message : 'Unable to update password.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeOthers = async () => {
    if (isPreviewMode) return;
    setBusy(true);
    try {
      await revokeOtherSessions();
      onToast('success', 'All other browser sessions have been signed out.');
    } catch (err) {
      onToast(
        'error',
        err instanceof Error ? err.message : 'Failed to revoke other sessions.'
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="border-b border-slate-200 pb-5">
        <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
          Profile &amp; Session Security
        </h1>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
          <h2 className="font-display text-sm font-semibold text-slate-900">
            Account &amp; Global Role
          </h2>
          <dl className="mt-4 grid grid-cols-1 gap-5 sm:grid-cols-2 text-sm">
            <div>
              <dt className="text-xs text-slate-500">Name</dt>
              <dd className="mt-1 font-medium text-slate-900">
                {currentUser.name}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Email</dt>
              <dd className="mt-1 font-mono text-xs text-slate-800">
                {currentUser.email}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Global Role</dt>
              <dd className="mt-1 font-mono text-xs font-semibold text-slate-900">
                {currentUser.role}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Account Status</dt>
              <dd className="mt-1">
                <StatusText status={currentUser.status} />
              </dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-xs text-slate-500">Company Timezone</dt>
              <dd className="mt-1 font-mono text-xs text-slate-800">
                {systemSettings.timezone} ({data.todayInTz} · {data.timeInTz})
              </dd>
            </div>
          </dl>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs space-y-4">
          <div className="flex items-center gap-2">
            <FolderKanban className="h-4 w-4 text-slate-500" />
            <h2 className="font-display text-sm font-semibold text-slate-900">
              Assigned Projects ({data.projects.length})
            </h2>
          </div>
          {data.projects.length === 0 ? (
            <p className="text-xs text-slate-500">
              No projects assigned yet.
            </p>
          ) : (
            <div className="divide-y divide-slate-100 text-xs">
              {data.projects.map((p) => (
                <div
                  key={p.projectId}
                  className="flex items-center justify-between py-2.5"
                >
                  <div>
                    <p className="font-semibold text-slate-900">{p.name}</p>
                    <p className="font-mono text-[11px] text-slate-400">
                      {p.projectId} · Role: {p.callerProjectRole || 'SUPER_ADMIN'}
                    </p>
                  </div>
                  <StatusText status={p.status} />
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Persistent Session & Optional Password Card */}
        <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs space-y-4 lg:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-slate-600" />
              <h2 className="font-display text-sm font-semibold text-slate-900">
                Persistent Browser Session &amp; Password Protection
              </h2>
            </div>
            <button
              type="button"
              disabled={busy || isPreviewMode}
              onClick={() => void handleRevokeOthers()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>Sign Out Other Browsers</span>
            </button>
          </div>

          <p className="text-xs text-slate-600 leading-relaxed">
            Your DayFlow session stays active across page reloads and browser restarts until you click Sign Out.{' '}
            {currentUser.hasPassword
              ? 'Password protection is currently enabled on your account.'
              : 'You can optionally set a personal password below if you want password verification on future logins.'}
          </p>

          <form
            onSubmit={handlePasswordSubmit}
            className="grid grid-cols-1 gap-3 sm:grid-cols-3 items-end border-t border-slate-100 pt-4"
          >
            {currentUser.hasPassword && (
              <div>
                <label className="block text-xs font-medium text-slate-700">
                  Current Password
                </label>
                <input
                  type="password"
                  required
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs"
                />
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-slate-700">
                {currentUser.hasPassword ? 'New Password' : 'Set Account Password'}
              </label>
              <input
                type="password"
                required
                minLength={6}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Minimum 6 characters"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs"
              />
            </div>
            <div>
              <button
                type="submit"
                disabled={busy || isPreviewMode}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <KeyRound className="h-3.5 w-3.5" />
                <span>
                  {currentUser.hasPassword ? 'Update Password' : 'Set Password'}
                </span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
