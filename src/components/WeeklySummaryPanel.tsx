import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarDays,
  Check,
  ChevronDown,
  Copy,
  FileText,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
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

  const [selectedSprintIds, setSelectedSprintIds] = useState<string[]>(() =>
    defaultSelection.selectedSprints.map((s) => s.sprintId)
  );
  const hasManualSelectionRef = useRef(false);
  const initializedSelectionRef = useRef(false);

  const [useDateRangeFallback, setUseDateRangeFallback] = useState(false);
  const defaultBounds = getWeekBounds(
    defaultSelection.periodStart || todayInTz
  );
  const [weekStart, setWeekStart] = useState(defaultBounds.weekStart);
  const [weekEnd, setWeekEnd] = useState(defaultBounds.weekEnd);

  // Collapsible searchable multi-select dropdown state
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [sprintSearch, setSprintSearch] = useState('');
  const dropdownContainerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Editable summary state
  const [editorText, setEditorText] = useState('');
  const [lastGeneratedText, setLastGeneratedText] = useState('');
  const [confirmOverwriteOpen, setConfirmOverwriteOpen] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.projectId, p])),
    [projects]
  );

  const sprintById = useMemo(
    () => new Map(sprints.map((s) => [s.sprintId, s])),
    [sprints]
  );

  // Initial default selection only (never overwrite once user manually picks sprints)
  useEffect(() => {
    if (!initializedSelectionRef.current && availableSprints.length > 0) {
      setSelectedSprintIds(
        defaultSelection.selectedSprints.map((s) => s.sprintId)
      );
      initializedSelectionRef.current = true;
      return;
    }

    if (!hasManualSelectionRef.current) {
      setSelectedSprintIds(
        defaultSelection.selectedSprints.map((s) => s.sprintId)
      );
      const bounds = getWeekBounds(defaultSelection.periodStart || todayInTz);
      setWeekStart(bounds.weekStart);
      setWeekEnd(bounds.weekEnd);
    } else if (allowedProjectSet) {
      // If project filter changed, keep only sprints belonging to authorized scope
      setSelectedSprintIds((prev) =>
        prev.filter((id) => {
          const sp = sprintById.get(id);
          return sp && allowedProjectSet.has(sp.projectId);
        })
      );
    }
  }, [
    availableSprints.length,
    defaultSelection.selectedSprints,
    defaultSelection.periodStart,
    todayInTz,
    allowedProjectSet,
    sprintById,
  ]);

  // Close dropdown on click outside or Escape
  useEffect(() => {
    if (!dropdownOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (
        dropdownContainerRef.current &&
        !dropdownContainerRef.current.contains(event.target as Node)
      ) {
        setDropdownOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEscape);
    window.setTimeout(() => searchInputRef.current?.focus(), 20);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [dropdownOpen]);

  const filteredSprints = useMemo(() => {
    const q = sprintSearch.trim().toLowerCase();
    if (!q) return availableSprints;
    return availableSprints.filter((sp) => {
      const proj = projectById.get(sp.projectId);
      const projName = (proj?.name || '').toLowerCase();
      return (
        sp.name.toLowerCase().includes(q) ||
        sp.sprintId.toLowerCase().includes(q) ||
        sp.projectId.toLowerCase().includes(q) ||
        projName.includes(q) ||
        sp.status.toLowerCase().includes(q)
      );
    });
  }, [availableSprints, sprintSearch, projectById]);

  const visibleSprintIds = useMemo(
    () => filteredSprints.map((s) => s.sprintId),
    [filteredSprints]
  );

  const selectedSprintObjects = useMemo(
    () =>
      selectedSprintIds
        .map((id) => sprintById.get(id))
        .filter((s): s is SprintOverviewSummary => Boolean(s)),
    [selectedSprintIds, sprintById]
  );

  const hasManualTextEdits =
    lastGeneratedText.length > 0 && editorText !== lastGeneratedText;

  const toggleSprintId = (sprintId: string) => {
    hasManualSelectionRef.current = true;
    setSelectedSprintIds((prev) =>
      prev.includes(sprintId)
        ? prev.filter((id) => id !== sprintId)
        : [...prev, sprintId]
    );
  };

  const handleSelectAllVisible = () => {
    hasManualSelectionRef.current = true;
    setSelectedSprintIds((prev) => {
      const set = new Set(prev);
      for (const id of visibleSprintIds) set.add(id);
      return Array.from(set);
    });
  };

  const handleClearSelection = () => {
    hasManualSelectionRef.current = true;
    setSelectedSprintIds([]);
  };

  const handleResetDefaultSelection = () => {
    hasManualSelectionRef.current = false;
    setSelectedSprintIds(
      defaultSelection.selectedSprints.map((s) => s.sprintId)
    );
  };

  const runGenerate = async () => {
    if (!useDateRangeFallback && selectedSprintIds.length === 0) {
      setErrorMessage('Select at least one sprint before generating a summary.');
      return;
    }

    setBusy(true);
    setStatusMessage(null);
    setErrorMessage(null);
    setCopied(false);
    setConfirmOverwriteOpen(false);
    setDropdownOpen(false);

    try {
      const payload =
        !useDateRangeFallback && selectedSprintIds.length > 0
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
        setEditorText('');
        setLastGeneratedText('');
        setStatusMessage(
          res.message ||
            'No completed or in-progress work available for the selected sprint period.'
        );
        return;
      }

      setEditorText(res.text);
      setLastGeneratedText(res.text);
      setStatusMessage(
        'Summary generated below. Review or edit directly if needed, then click Copy.'
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Failed to generate weekly summary'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleRequestGenerate = () => {
    if (hasManualTextEdits && editorText.trim().length > 0) {
      setConfirmOverwriteOpen(true);
      return;
    }
    void runGenerate();
  };

  const handleCopyCurrent = async () => {
    if (!editorText.trim()) return;
    setErrorMessage(null);
    try {
      await navigator.clipboard.writeText(editorText);
      setCopied(true);
      setStatusMessage('Weekly Team Update copied to clipboard.');
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      setErrorMessage(
        'Clipboard access was blocked by your browser. Your edited summary is preserved below — select the text and copy it manually.'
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
            Weekly Team Update
          </h2>
          <p className="mt-0.5 text-xs text-slate-600">
            Select sprint(s), generate a consolidated Work Completed &amp; Work In Progress summary, adjust text if needed, and copy.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {manageableProjects.length > 0 && (
            <select
              aria-label="Weekly summary project filter"
              value={scopeProjectId}
              onChange={(e) => setScopeProjectId(e.target.value)}
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800"
            >
              <option value="">All Authorized Projects</option>
              {manageableProjects.map((p) => (
                <option key={p.projectId} value={p.projectId}>
                  {p.name}
                </option>
              ))}
            </select>
          )}

          {availableSprints.length === 0 && (
            <button
              type="button"
              onClick={() => setUseDateRangeFallback((v) => !v)}
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
            >
              {useDateRangeFallback ? 'Select Sprint(s)' : 'Use Mon–Fri Range'}
            </button>
          )}
        </div>
      </div>

      {/* Sprint Multi-Select Checkbox Dropdown + Generate Summary */}
      {!useDateRangeFallback ? (
        <div className="space-y-2.5">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="relative flex-1" ref={dropdownContainerRef}>
              <label
                id="weekly-sprint-dropdown-label"
                className="block text-xs font-semibold text-slate-700 mb-1"
              >
                Select Sprint(s)
              </label>

              <button
                type="button"
                aria-labelledby="weekly-sprint-dropdown-label"
                aria-expanded={dropdownOpen}
                aria-haspopup="listbox"
                onClick={() => setDropdownOpen((o) => !o)}
                className="flex w-full items-center justify-between gap-3 rounded-lg border border-slate-300 bg-white px-3 py-2 text-left text-sm text-slate-900 hover:border-slate-400 focus:border-blue-600 focus:outline-none"
              >
                <span className="truncate">
                  {selectedSprintObjects.length === 0
                    ? 'Select Sprint(s)...'
                    : selectedSprintObjects.length <= 2
                    ? selectedSprintObjects.map((s) => s.name).join(', ')
                    : `${selectedSprintObjects[0].name}, ${selectedSprintObjects[1].name} (+${
                        selectedSprintObjects.length - 2
                      } more)`}
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  <span className="font-mono text-xs font-medium text-slate-500 tabular-nums">
                    {selectedSprintIds.length} selected
                  </span>
                  <ChevronDown
                    className={`h-4 w-4 text-slate-400 transition-transform ${
                      dropdownOpen ? 'rotate-180' : ''
                    }`}
                  />
                </span>
              </button>

              {dropdownOpen && (
                <div className="absolute left-0 right-0 z-30 mt-1.5 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl">
                  {/* Search input */}
                  <div className="flex items-center gap-2 border-b border-slate-200 px-3 py-2">
                    <Search className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                    <input
                      ref={searchInputRef}
                      type="text"
                      value={sprintSearch}
                      onChange={(e) => setSprintSearch(e.target.value)}
                      placeholder="Search sprints by name, project, or status..."
                      className="w-full bg-transparent text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none"
                    />
                    {sprintSearch && (
                      <button
                        type="button"
                        onClick={() => setSprintSearch('')}
                        className="text-slate-400 hover:text-slate-700"
                        aria-label="Clear sprint search"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  {/* Action bar inside dropdown */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50 px-3 py-1.5 text-[11px]">
                    <span className="font-mono text-slate-600 tabular-nums">
                      {selectedSprintIds.length} of {availableSprints.length} selected
                    </span>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={handleSelectAllVisible}
                        disabled={visibleSprintIds.length === 0}
                        className="font-semibold text-blue-700 hover:underline disabled:opacity-40"
                      >
                        Select All{sprintSearch.trim() ? ' (Filtered)' : ''}
                      </button>
                      <button
                        type="button"
                        onClick={handleClearSelection}
                        disabled={selectedSprintIds.length === 0}
                        className="font-medium text-slate-600 hover:text-slate-900 disabled:opacity-40"
                      >
                        Clear Selection
                      </button>
                      <button
                        type="button"
                        onClick={handleResetDefaultSelection}
                        className="font-medium text-slate-600 hover:text-slate-900"
                      >
                        Default
                      </button>
                    </div>
                  </div>

                  {/* Scrollable checklist */}
                  <div
                    role="listbox"
                    aria-multiselectable="true"
                    className="max-h-64 overflow-y-auto divide-y divide-slate-100"
                  >
                    {filteredSprints.length === 0 ? (
                      <div className="px-4 py-6 text-center text-xs text-slate-500">
                        {availableSprints.length === 0
                          ? 'No sprints found in the selected project scope.'
                          : 'No sprints match your search filter.'}
                      </div>
                    ) : (
                      filteredSprints.map((sp) => {
                        const checked = selectedSprintIds.includes(sp.sprintId);
                        const proj = projectById.get(sp.projectId);
                        return (
                          <label
                            key={sp.sprintId}
                            className={`flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 text-xs transition-colors ${
                              checked
                                ? 'bg-blue-50/70 text-slate-900'
                                : 'bg-white text-slate-700 hover:bg-slate-50'
                            }`}
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleSprintId(sp.sprintId)}
                                className="h-4 w-4 shrink-0 rounded border-slate-300 accent-blue-700"
                              />
                              <div className="min-w-0">
                                <p className="truncate font-medium text-slate-900">
                                  {sp.name}
                                </p>
                                <p className="truncate text-[11px] text-slate-500">
                                  {proj?.name || sp.projectId} ({sp.projectId}) ·{' '}
                                  <span className="font-mono tabular-nums">
                                    {sp.startDate} to {sp.endDate}
                                  </span>
                                </p>
                              </div>
                            </div>
                            <span
                              className={`shrink-0 font-mono text-[11px] font-semibold ${
                                sp.status === 'Active'
                                  ? 'text-emerald-700'
                                  : sp.status === 'Closed'
                                  ? 'text-slate-500'
                                  : sp.status === 'Paused'
                                  ? 'text-orange-700'
                                  : 'text-blue-700'
                              }`}
                            >
                              {sp.status}
                            </span>
                          </label>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              disabled={busy || selectedSprintIds.length === 0}
              onClick={handleRequestGenerate}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} />
              <span>{busy ? 'Generating...' : 'Generate Summary'}</span>
            </button>
          </div>

          {/* Compact Selected Sprint Chips */}
          {selectedSprintObjects.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {selectedSprintObjects.slice(0, 6).map((sp) => (
                <span
                  key={sp.sprintId}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs text-slate-800"
                >
                  <span className="font-medium">{sp.name}</span>
                  {!scopeProjectId && (
                    <span className="text-[11px] text-slate-500">
                      · {projectById.get(sp.projectId)?.name || sp.projectId}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => toggleSprintId(sp.sprintId)}
                    className="rounded text-slate-400 hover:text-slate-700"
                    aria-label={`Remove ${sp.name}`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
              {selectedSprintObjects.length > 6 && (
                <span className="text-xs font-medium text-slate-500">
                  +{selectedSprintObjects.length - 6} more selected
                </span>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-end justify-between gap-3 rounded-lg border border-slate-100 bg-slate-50/70 p-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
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
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={handleRequestGenerate}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
            <span>{busy ? 'Generating...' : 'Generate Summary'}</span>
          </button>
        </div>
      )}

      {/* Overwrite Confirmation Prompt if manually edited */}
      {confirmOverwriteOpen && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs text-amber-950">
          <span>
            You have manually edited the summary text below. Regenerating will replace your current edits.
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmOverwriteOpen(false)}
              className="rounded border border-amber-300 bg-white px-2.5 py-1 font-medium text-amber-900 hover:bg-amber-100 whitespace-nowrap"
            >
              Keep My Edits
            </button>
            <button
              type="button"
              onClick={() => void runGenerate()}
              className="rounded bg-amber-800 px-3 py-1 font-semibold text-white hover:bg-amber-900 whitespace-nowrap"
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

      {/* Prepopulated Editable Text Box Directly Below */}
      <div className="space-y-2 border-t border-slate-100 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-slate-700">
            <FileText className="h-3.5 w-3.5 text-slate-500" />
            <span>
              Weekly Summary Editor
              {hasManualTextEdits ? ' · Edited' : ''}
            </span>
          </div>
          <button
            type="button"
            disabled={!editorText.trim()}
            onClick={handleCopyCurrent}
            className="inline-flex items-center gap-1.5 rounded-md border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-semibold text-blue-800 hover:bg-blue-100 disabled:opacity-40 whitespace-nowrap"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-700" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>

        <textarea
          aria-label="Weekly team update editor"
          rows={11}
          value={editorText}
          onChange={(e) => {
            setEditorText(e.target.value);
            setCopied(false);
          }}
          placeholder="Select Sprint(s) above and click Generate Summary to prefill this editable Weekly Team Update..."
          className="w-full rounded-lg border border-slate-300 bg-slate-50/70 p-3.5 font-sans text-sm leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none"
        />
      </div>
    </section>
  );
};
