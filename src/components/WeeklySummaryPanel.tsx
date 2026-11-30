import React, { useEffect, useMemo, useState } from 'react';
import { CalendarDays, Check, Copy, FileText, RefreshCw } from 'lucide-react';
import type { ProjectSummary, SprintOverviewSummary } from '../types';
import {
  generateWeeklySummary,
  getDefaultSummarySprints,
  getWeekBounds,
} from '../lib/api';

interface WeeklySummaryPanelProps {
  todayInTz: string;
  projects?: ProjectSummary[];
  sprints?: SprintOverviewSummary[];
  selectedProjectId?: string;
}

export const WeeklySummaryPanel: React.FC<WeeklySummaryPanelProps> = ({
  todayInTz,
  projects = [],
  sprints = [],
  selectedProjectId = '',
}) => {
  const manageableProjects = useMemo(
    () => projects.filter((p) => p.canManage),
    [projects]
  );

  const [scopeProjectId, setScopeProjectId] = useState(selectedProjectId);
  useEffect(() => {
    setScopeProjectId(selectedProjectId);
  }, [selectedProjectId]);

  const allowedProjectSet = useMemo(() => {
    if (scopeProjectId) return new Set([scopeProjectId]);
    if (manageableProjects.length > 0) {
      return new Set(manageableProjects.map((p) => p.projectId));
    }
    return undefined;
  }, [scopeProjectId, manageableProjects]);

  const defaultSelection = useMemo(
    () => getDefaultSummarySprints(sprints, todayInTz, allowedProjectSet),
    [sprints, todayInTz, allowedProjectSet]
  );

  const [selectionMode, setSelectionMode] = useState<'sprints' | 'week'>(
    defaultSelection.selectedSprints.length > 0 ? 'sprints' : 'week'
  );

  const [selectedSprintIds, setSelectedSprintIds] = useState<string[]>(() =>
    defaultSelection.selectedSprints.map((s) => s.sprintId)
  );

  const defaultBounds = getWeekBounds(
    defaultSelection.periodStart || todayInTz
  );
  const [weekStart, setWeekStart] = useState(defaultBounds.weekStart);
  const [weekEnd, setWeekEnd] = useState(defaultBounds.weekEnd);

  const [generatedText, setGeneratedText] = useState('');
  const [hasUnsavedEdits, setHasUnsavedEdits] = useState(false);
  const [confirmOverwriteOpen, setConfirmOverwriteOpen] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  const projectMap = useMemo(
    () => new Map(projects.map((p) => [p.projectId, p.name])),
    [projects]
  );

  const availableSprints = useMemo(() => {
    return sprints
      .filter(
        (s) =>
          s.status !== 'Archived' &&
          (!allowedProjectSet || allowedProjectSet.has(s.projectId))
      )
      .slice()
      .sort((a, b) => b.startDate.localeCompare(a.startDate));
  }, [sprints, allowedProjectSet]);

  useEffect(() => {
    setSelectedSprintIds(
      defaultSelection.selectedSprints.map((s) => s.sprintId)
    );
    setSelectionMode(
      defaultSelection.selectedSprints.length > 0 ? 'sprints' : 'week'
    );
    const bounds = getWeekBounds(defaultSelection.periodStart || todayInTz);
    setWeekStart(bounds.weekStart);
    setWeekEnd(bounds.weekEnd);
  }, [
    defaultSelection.selectedSprints,
    defaultSelection.periodStart,
    todayInTz,
  ]);

  const toggleSprintId = (sprintId: string) => {
    setSelectedSprintIds((prev) =>
      prev.includes(sprintId)
        ? prev.filter((id) => id !== sprintId)
        : [...prev, sprintId]
    );
  };

  const runGenerate = async (copyAfterGenerate: boolean) => {
    setBusy(true);
    setStatusMessage(null);
    setErrorMessage(null);
    setCopied(false);
    setConfirmOverwriteOpen(false);

    try {
      const payload =
        selectionMode === 'sprints' && selectedSprintIds.length > 0
          ? {
              sprintIds: selectedSprintIds,
              projectId: scopeProjectId || undefined,
            }
          : {
              weekStart,
              weekEnd,
              projectId: scopeProjectId || undefined,
            };

      const res = await generateWeeklySummary(payload);

      if (res.empty) {
        setGeneratedText('');
        setHasUnsavedEdits(false);
        setShowPreview(false);
        setStatusMessage(
          res.message ||
            'No completed or in-progress work available for the selected sprint period.'
        );
        return;
      }

      setGeneratedText(res.text);
      setHasUnsavedEdits(false);
      setShowPreview(true);

      if (copyAfterGenerate) {
        try {
          await navigator.clipboard.writeText(res.text);
          setCopied(true);
          setStatusMessage('Weekly summary generated and copied to clipboard.');
        } catch {
          setStatusMessage(
            'Weekly summary generated below. Automatic clipboard access was blocked — click Copy to copy.'
          );
        }
      } else {
        setStatusMessage('Weekly summary generated. Review or refine below.');
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Failed to generate weekly summary'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleRequestGenerate = (copyAfter: boolean) => {
    if (showPreview && hasUnsavedEdits && generatedText.trim()) {
      setConfirmOverwriteOpen(true);
      return;
    }
    void runGenerate(copyAfter);
  };

  const handleCopyLatest = async () => {
    if (!generatedText.trim()) return;
    setErrorMessage(null);
    try {
      await navigator.clipboard.writeText(generatedText);
      setCopied(true);
      setStatusMessage('Latest weekly update text copied to clipboard.');
    } catch {
      setErrorMessage(
        'Clipboard access denied. Select the text below and copy manually.'
      );
    }
  };

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
            <CalendarDays className="h-3.5 w-3.5 text-slate-400" />
            <span className="font-medium text-slate-700">
              {defaultSelection.label}
            </span>
          </div>
          <h2 className="mt-1 font-display text-base font-semibold text-slate-900">
            Weekly Team Update (Sprint-Based)
          </h2>
          <p className="mt-0.5 text-xs text-slate-600">
            Generates a clean two-section update (Work Completed and Work In Progress) from authorized Mon–Fri sprints without names, dates, hours, or blocked items.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {manageableProjects.length > 0 && (
            <select
              aria-label="Weekly summary project scope"
              value={scopeProjectId}
              onChange={(e) => setScopeProjectId(e.target.value)}
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800"
            >
              <option value="">All Managed Projects</option>
              {manageableProjects.map((p) => (
                <option key={p.projectId} value={p.projectId}>
                  {p.name}
                </option>
              ))}
            </select>
          )}

          <div className="flex rounded-md bg-slate-100 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setSelectionMode('sprints')}
              className={`rounded px-2.5 py-1 font-medium ${
                selectionMode === 'sprints'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600'
              }`}
            >
              By Sprint
            </button>
            <button
              type="button"
              onClick={() => setSelectionMode('week')}
              className={`rounded px-2.5 py-1 font-medium ${
                selectionMode === 'week'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600'
              }`}
            >
              Mon–Fri Range
            </button>
          </div>

          <button
            type="button"
            disabled={busy}
            onClick={() => handleRequestGenerate(true)}
            className="inline-flex items-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-800 disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            <span>
              {busy ? 'Generating...' : 'Generate & Copy Update'}
            </span>
          </button>
        </div>
      </div>

      {/* Sprint Multi-Selector or Mon-Fri Week Selector */}
      {selectionMode === 'sprints' ? (
        <div className="space-y-2 rounded-lg border border-slate-100 bg-slate-50/70 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-slate-700">
              Select Sprint(s) ({selectedSprintIds.length} selected)
            </span>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() =>
                  setSelectedSprintIds(
                    defaultSelection.selectedSprints.map((s) => s.sprintId)
                  )
                }
                className="font-medium text-blue-700 hover:underline"
              >
                Use {defaultSelection.isWeekend ? 'Last Closed' : 'Default Current'}
              </button>
              <button
                type="button"
                onClick={() =>
                  setSelectedSprintIds(availableSprints.slice(0, 5).map((s) => s.sprintId))
                }
                className="text-slate-600 hover:text-slate-900 hover:underline"
              >
                Recent 5
              </button>
              {selectedSprintIds.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedSprintIds([])}
                  className="text-slate-500 hover:text-slate-800"
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          {availableSprints.length === 0 ? (
            <p className="text-xs text-slate-500">
              No active or historical sprints found in this project scope. Switch to Mon–Fri Range above to summarize unlinked entries.
            </p>
          ) : (
            <div className="flex flex-wrap gap-2 max-h-32 overflow-y-auto pt-1">
              {availableSprints.slice(0, 20).map((sp) => {
                const checked = selectedSprintIds.includes(sp.sprintId);
                return (
                  <label
                    key={sp.sprintId}
                    className={`inline-flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-colors ${
                      checked
                        ? 'border-blue-600 bg-blue-50 text-slate-900'
                        : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleSprintId(sp.sprintId)}
                      className="rounded border-slate-300 accent-blue-700"
                    />
                    <span className="font-medium">
                      {!scopeProjectId
                        ? `${projectMap.get(sp.projectId) || sp.projectId} · `
                        : ''}
                      {sp.name}
                    </span>
                    <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                      {sp.startDate}–{sp.endDate} · {sp.status}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-100 bg-slate-50/70 p-3 text-xs">
          <span className="font-medium text-slate-700">Mon–Fri Period:</span>
          <input
            type="date"
            aria-label="Reporting week Monday start"
            value={weekStart}
            onChange={(e) => {
              const b = getWeekBounds(e.target.value);
              setWeekStart(b.weekStart);
              setWeekEnd(b.weekEnd);
            }}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1 font-mono text-xs"
          />
          <span className="text-slate-400">to</span>
          <input
            type="date"
            aria-label="Reporting week Friday end"
            value={weekEnd}
            onChange={(e) => setWeekEnd(e.target.value)}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1 font-mono text-xs"
          />
          <span className="text-slate-500">
            (Monday–Friday working week bounds)
          </span>
        </div>
      )}

      {confirmOverwriteOpen && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs text-amber-950">
          <span>
            You manually edited the preview text below. Regenerating will replace your unsaved edits.
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmOverwriteOpen(false)}
              className="rounded border border-amber-300 bg-white px-2.5 py-1 font-medium text-amber-900 hover:bg-amber-100"
            >
              Keep My Edits
            </button>
            <button
              type="button"
              onClick={() => void runGenerate(true)}
              className="rounded bg-amber-800 px-3 py-1 font-semibold text-white hover:bg-amber-900"
            >
              Replace &amp; Regenerate
            </button>
          </div>
        </div>
      )}

      {statusMessage && (
        <div
          role="status"
          className="rounded-md border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-medium text-emerald-900"
        >
          {statusMessage}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2 text-xs text-red-800"
        >
          {errorMessage}
        </div>
      )}

      {showPreview && (
        <div className="space-y-2 border-t border-slate-100 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-medium text-slate-700">
              <FileText className="h-3.5 w-3.5 text-slate-500" />
              <span>
                Editable Weekly Team Update {hasUnsavedEdits ? '(Edited manually)' : ''}
              </span>
            </div>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => handleRequestGenerate(false)}
                className="text-xs font-medium text-slate-600 hover:text-slate-900 hover:underline"
              >
                Regenerate
              </button>
              <button
                type="button"
                onClick={handleCopyLatest}
                className="inline-flex items-center gap-1.5 rounded-md border border-blue-200 bg-blue-50 px-3 py-1 text-xs font-semibold text-blue-800 hover:bg-blue-100"
              >
                <Copy className="h-3.5 w-3.5" />
                <span>Copy</span>
              </button>
            </div>
          </div>
          <textarea
            aria-label="Weekly team update text"
            rows={11}
            value={generatedText}
            onChange={(e) => {
              setGeneratedText(e.target.value);
              setHasUnsavedEdits(true);
              setCopied(false);
            }}
            className="w-full rounded-md border border-slate-300 bg-slate-50 p-3 font-sans text-sm leading-relaxed text-slate-900 focus:border-blue-600 focus:bg-white focus:outline-none"
          />
        </div>
      )}
    </section>
  );
};
