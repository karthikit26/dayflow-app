import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  Columns,
  Download,
  ExternalLink,
  RotateCcw,
  Save,
  Search,
} from 'lucide-react';
import type {
  ReportColumnId,
  ReportColumnPreference,
  SemanticWorkStatus,
} from '../types';
import {
  buildReportCsvExportUrl,
  fetchWorkReports,
  formatUtcInTimezone,
  isHttpUrl,
  resetReportPreference,
  saveReportPreference,
  type BootstrapPayload,
  type WorkReportResponse,
} from '../lib/api';
import { StatusText } from './StatusText';
import { WeeklySummaryPanel } from './WeeklySummaryPanel';

interface ProgressReportsViewProps {
  data: BootstrapPayload;
  activeProjectId: string;
  onRefresh: () => Promise<void>;
  onToast: (tone: 'success' | 'error' | 'info', message: string) => void;
  isPreviewMode?: boolean;
}

const COLUMN_LABELS: Record<ReportColumnId, string> = {
  workDate: 'Work Date',
  project: 'Project',
  member: 'Team Member',
  summary: 'Work Summary',
  details: 'Details',
  category: 'Category',
  status: 'Status',
  sprint: 'Sprint',
  adoReference: 'ADO Reference',
  createdBy: 'Recorded By',
  createdAt: 'Created At',
  updatedAt: 'Updated At',
};

const SORTABLE_COLUMN_FIELD: Partial<Record<ReportColumnId, string>> = {
  workDate: 'workDate',
  project: 'projectName',
  member: 'memberName',
  summary: 'summary',
  category: 'category',
  status: 'status',
  sprint: 'sprintName',
  createdBy: 'createdBy',
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
};

export const ProgressReportsScreen: React.FC<ProgressReportsViewProps> = ({
  data,
  activeProjectId,
  onRefresh,
  onToast,
  isPreviewMode = false,
}) => {
  const effectiveIsMember =
    isPreviewMode || data.currentUser.role === 'MEMBER';

  // Preferences state initialized from server
  const [columns, setColumns] = useState<ReportColumnPreference[]>(() =>
    data.reportPreference.columns
      .slice()
      .sort((a, b) => a.order - b.order)
  );
  const [sortBy, setSortBy] = useState<string>(
    data.reportPreference.sortBy || 'workDate'
  );
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>(
    data.reportPreference.sortDir || 'desc'
  );
  const [pageSize, setPageSize] = useState<number>(
    data.reportPreference.pageSize || 25
  );

  // Filter state
  const [projectFilter, setProjectFilter] = useState<string>(
    activeProjectId || data.reportPreference.defaultFilters?.projectId || ''
  );
  const [sprintFilter, setSprintFilter] = useState<string>(
    data.reportPreference.defaultFilters?.sprintId || ''
  );
  const [userFilter, setUserFilter] = useState<string>(
    effectiveIsMember
      ? data.currentUser.userId
      : data.reportPreference.defaultFilters?.userId || ''
  );
  const [semanticFilter, setSemanticFilter] = useState<
    SemanticWorkStatus | ''
  >(data.reportPreference.defaultFilters?.semanticStatus || '');
  const [categoryFilter, setCategoryFilter] = useState<string>(
    data.reportPreference.defaultFilters?.category || ''
  );
  const [startDate, setStartDate] = useState<string>(
    data.reportPreference.defaultFilters?.startDate || ''
  );
  const [endDate, setEndDate] = useState<string>(
    data.reportPreference.defaultFilters?.endDate || ''
  );
  const [searchInput, setSearchInput] = useState<string>(
    data.reportPreference.defaultFilters?.search || ''
  );
  const [debouncedSearch, setDebouncedSearch] = useState<string>(searchInput);
  const [page, setPage] = useState<number>(1);

  const [showColumnCustomizer, setShowColumnCustomizer] = useState(false);
  const [prefBusy, setPrefBusy] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);

  const [report, setReport] = useState<WorkReportResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setProjectFilter(activeProjectId);
    setPage(1);
  }, [activeProjectId]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const distinctCategories = useMemo(() => {
    const cats = new Set<string>(data.workEntries.map((w) => w.category));
    const catField = data.workFieldDefinitions.find(
      (f) => f.systemRole === 'category'
    );
    if (catField) {
      for (const opt of data.workFieldOptions) {
        if (opt.fieldId === catField.fieldId && opt.active) {
          cats.add(opt.value);
        }
      }
    }
    return Array.from(cats).sort();
  }, [data.workEntries, data.workFieldDefinitions, data.workFieldOptions]);

  const visibleSprints = useMemo(
    () =>
      projectFilter
        ? data.sprints.filter((s) => s.projectId === projectFilter)
        : data.sprints,
    [data.sprints, projectFilter]
  );

  const queryParams = useMemo(
    () => ({
      projectId: projectFilter || undefined,
      sprintId: sprintFilter || undefined,
      userId: effectiveIsMember
        ? data.currentUser.userId
        : userFilter || undefined,
      semanticStatus: (semanticFilter || undefined) as
        | SemanticWorkStatus
        | undefined,
      category: categoryFilter || undefined,
      startDate: startDate || undefined,
      endDate: endDate || undefined,
      search: debouncedSearch || undefined,
      sortBy,
      sortDir,
      page,
      pageSize,
    }),
    [
      projectFilter,
      sprintFilter,
      effectiveIsMember,
      data.currentUser.userId,
      userFilter,
      semanticFilter,
      categoryFilter,
      startDate,
      endDate,
      debouncedSearch,
      sortBy,
      sortDir,
      page,
      pageSize,
    ]
  );

  const loadReports = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchWorkReports(queryParams);
      setReport(res);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Unable to load work progress report.'
      );
    } finally {
      setLoading(false);
    }
  }, [queryParams]);

  useEffect(() => {
    void loadReports();
  }, [loadReports, data.workEntries.length]);

  const orderedVisibleColumns = useMemo(
    () =>
      columns
        .filter((c) => {
          if (effectiveIsMember && c.columnId === 'member') return false;
          return c.visible;
        })
        .sort((a, b) => a.order - b.order),
    [columns, effectiveIsMember]
  );

  const toggleColumnVisibility = (columnId: ReportColumnId) => {
    if (effectiveIsMember && columnId === 'member') return;
    setColumns((prev) =>
      prev.map((c) =>
        c.columnId === columnId ? { ...c, visible: !c.visible } : c
      )
    );
  };

  const moveColumn = (columnId: ReportColumnId, dir: -1 | 1) => {
    setColumns((prev) => {
      const sorted = prev.slice().sort((a, b) => a.order - b.order);
      const idx = sorted.findIndex((c) => c.columnId === columnId);
      const nextIdx = idx + dir;
      if (idx === -1 || nextIdx < 0 || nextIdx >= sorted.length) return prev;
      const [item] = sorted.splice(idx, 1);
      sorted.splice(nextIdx, 0, item);
      return sorted.map((c, i) => ({ ...c, order: i + 1 }));
    });
  };

  const setColumnWidth = (columnId: ReportColumnId, width: number) => {
    setColumns((prev) =>
      prev.map((c) => (c.columnId === columnId ? { ...c, width } : c))
    );
  };

  const handleSavePreferences = async () => {
    if (isPreviewMode) {
      onToast(
        'info',
        'Preview Mode: Report column customization applied locally for preview.'
      );
      return;
    }
    setPrefBusy(true);
    try {
      const saved = await saveReportPreference({
        columns,
        defaultFilters: {
          projectId: projectFilter || undefined,
          sprintId: sprintFilter || undefined,
          userId: effectiveIsMember ? undefined : userFilter || undefined,
          semanticStatus: semanticFilter || undefined,
          category: categoryFilter || undefined,
          startDate: startDate || undefined,
          endDate: endDate || undefined,
          search: searchInput.trim() || undefined,
        },
        sortBy,
        sortDir,
        pageSize,
      });
      setColumns(saved.columns.slice().sort((a, b) => a.order - b.order));
      onToast('success', 'Report column & filter preferences saved.');
      await onRefresh();
    } catch (err) {
      onToast(
        'error',
        err instanceof Error ? err.message : 'Failed to save preferences'
      );
    } finally {
      setPrefBusy(false);
    }
  };

  const handleResetPreferences = async () => {
    if (isPreviewMode) return;
    setPrefBusy(true);
    try {
      const reset = await resetReportPreference();
      setColumns(reset.columns.slice().sort((a, b) => a.order - b.order));
      setSortBy(reset.sortBy || 'workDate');
      setSortDir(reset.sortDir || 'desc');
      setPageSize(reset.pageSize || 25);
      onToast('success', 'Report preferences reset to role defaults.');
      await onRefresh();
    } catch (err) {
      onToast(
        'error',
        err instanceof Error ? err.message : 'Failed to reset preferences'
      );
    } finally {
      setPrefBusy(false);
    }
  };

  const handleExportCsv = async () => {
    setExportBusy(true);
    try {
      const url = buildReportCsvExportUrl(queryParams);
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = `dayflow-work-report-${data.todayInTz}.csv`;
      a.click();
      URL.revokeObjectURL(objUrl);
      onToast('success', 'Work report exported to CSV.');
    } catch (err) {
      onToast(
        'error',
        err instanceof Error ? err.message : 'CSV export failed'
      );
    } finally {
      setExportBusy(false);
    }
  };

  const handleSortHeader = (colId: ReportColumnId) => {
    const field = SORTABLE_COLUMN_FIELD[colId];
    if (!field) return;
    if (sortBy === field) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(field);
      setSortDir(field === 'workDate' ? 'desc' : 'asc');
    }
    setPage(1);
  };

  const clearAllFilters = () => {
    setProjectFilter('');
    setSprintFilter('');
    setUserFilter(effectiveIsMember ? data.currentUser.userId : '');
    setSemanticFilter('');
    setCategoryFilter('');
    setStartDate('');
    setEndDate('');
    setSearchInput('');
    setPage(1);
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <p className="text-xs text-slate-500">
            Role Scope:{' '}
            <span className="font-mono font-semibold text-slate-700">
              {effectiveIsMember
                ? 'Personal Work Entries'
                : data.currentUser.role === 'SUPER_ADMIN'
                ? 'All Workspace Projects'
                : 'Administered Projects & Personal Work'}
            </span>
          </p>
          <h1 className="mt-1 font-display text-2xl font-bold tracking-tight text-slate-900">
            Progress &amp; Work Reports
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Filterable, sortable, paginated work logs with customizable per-user columns and safe CSV export.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => setShowColumnCustomizer((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <Columns className="h-3.5 w-3.5" />
            <span>Customize Columns</span>
          </button>

          <button
            type="button"
            disabled={exportBusy}
            onClick={() => void handleExportCsv()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
          >
            <Download className="h-3.5 w-3.5" />
            <span>{exportBusy ? 'Exporting...' : 'Export CSV'}</span>
          </button>
        </div>
      </div>

      {/* Prominent Sprint-Based Weekly Team Update ONLY for Admin & Super Admin */}
      {!effectiveIsMember && (
        <WeeklySummaryPanel
          todayInTz={data.todayInTz}
          projects={data.projects}
          sprints={data.sprints}
          selectedProjectId={projectFilter}
        />
      )}

      {/* Column Customizer Panel */}
      {showColumnCustomizer && (
        <section className="rounded-xl border border-slate-300 bg-white p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-900">
                Customize Report Table &amp; Saved Defaults
              </h2>
              <p className="text-xs text-slate-500">
                Toggle column visibility, reorder display sequence, and save as your persistent default view.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={prefBusy || isPreviewMode}
                onClick={() => void handleResetPreferences()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>Reset Defaults</span>
              </button>
              <button
                type="button"
                disabled={prefBusy}
                onClick={() => void handleSavePreferences()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-60"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{prefBusy ? 'Saving...' : 'Save Preferences'}</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {columns
              .slice()
              .sort((a, b) => a.order - b.order)
              .map((col, idx) => {
                const lockedMemberCol =
                  effectiveIsMember && col.columnId === 'member';
                return (
                  <div
                    key={col.columnId}
                    className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
                      lockedMemberCol
                        ? 'border-slate-100 bg-slate-50 text-slate-400'
                        : 'border-slate-200 bg-white text-slate-800'
                    }`}
                  >
                    <label className="inline-flex items-center gap-2 min-w-0">
                      <input
                        type="checkbox"
                        disabled={lockedMemberCol}
                        checked={lockedMemberCol ? false : col.visible}
                        onChange={() => toggleColumnVisibility(col.columnId)}
                        className="rounded border-slate-300 accent-blue-700"
                      />
                      <span className="truncate font-medium">
                        {COLUMN_LABELS[col.columnId]}
                      </span>
                    </label>

                    <div className="flex items-center gap-1 shrink-0">
                      <select
                        aria-label={`Width for ${COLUMN_LABELS[col.columnId]}`}
                        value={String(col.width || 180)}
                        disabled={lockedMemberCol}
                        onChange={(e) =>
                          setColumnWidth(col.columnId, Number(e.target.value))
                        }
                        className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px]"
                      >
                        <option value="110">Compact</option>
                        <option value="200">Standard</option>
                        <option value="340">Wide</option>
                      </select>
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveColumn(col.columnId, -1)}
                        className="rounded p-1 text-slate-500 hover:bg-slate-100 disabled:opacity-30"
                        title="Move left"
                      >
                        <ArrowUp className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === columns.length - 1}
                        onClick={() => moveColumn(col.columnId, 1)}
                        className="rounded p-1 text-slate-500 hover:bg-slate-100 disabled:opacity-30"
                        title="Move right"
                      >
                        <ArrowDown className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
          </div>
        </section>
      )}

      {/* Filters Toolbar */}
      <div className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-2 lg:grid-cols-8">
        <div className="relative lg:col-span-2">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search summary, details, ADO ref..."
            className="w-full rounded-lg border border-slate-300 pl-8 pr-3 py-1.5 text-xs"
          />
        </div>

        <select
          aria-label="Filter report by project"
          value={projectFilter}
          onChange={(e) => {
            setProjectFilter(e.target.value);
            setSprintFilter('');
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
        >
          <option value="">All Authorized Projects</option>
          {data.projects.map((p) => (
            <option key={p.projectId} value={p.projectId}>
              {p.name}
            </option>
          ))}
        </select>

        <select
          aria-label="Filter report by sprint"
          value={sprintFilter}
          onChange={(e) => {
            setSprintFilter(e.target.value);
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
        >
          <option value="">All Sprints</option>
          {visibleSprints.map((s) => (
            <option key={s.sprintId} value={s.sprintId}>
              {s.name}
            </option>
          ))}
        </select>

        {!effectiveIsMember && (
          <select
            aria-label="Filter report by member"
            value={userFilter}
            onChange={(e) => {
              setUserFilter(e.target.value);
              setPage(1);
            }}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
          >
            <option value="">All Members</option>
            {data.users.map((u) => (
              <option key={u.userId} value={u.userId}>
                {u.name}
              </option>
            ))}
          </select>
        )}

        <select
          aria-label="Filter report by work outcome"
          value={semanticFilter}
          onChange={(e) => {
            setSemanticFilter(e.target.value as SemanticWorkStatus | '');
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
        >
          <option value="">All Outcomes</option>
          <option value="completed">Completed</option>
          <option value="in_progress">In Progress</option>
          <option value="blocked">Blocked</option>
        </select>

        <select
          aria-label="Filter report by category"
          value={categoryFilter}
          onChange={(e) => {
            setCategoryFilter(e.target.value);
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
        >
          <option value="">All Categories</option>
          {distinctCategories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>

        <div className="flex items-center gap-1.5 lg:col-span-2">
          <input
            type="date"
            aria-label="Start date filter"
            value={startDate}
            onChange={(e) => {
              setStartDate(e.target.value);
              setPage(1);
            }}
            className="w-full rounded-lg border border-slate-300 px-2 py-1.5 font-mono text-xs"
          />
          <span className="text-xs text-slate-400">to</span>
          <input
            type="date"
            aria-label="End date filter"
            value={endDate}
            onChange={(e) => {
              setEndDate(e.target.value);
              setPage(1);
            }}
            className="w-full rounded-lg border border-slate-300 px-2 py-1.5 font-mono text-xs"
          />
        </div>
      </div>

      {/* Summary Counts Strip (Zero Hours Metrics) */}
      {report && (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white px-5 py-3 text-xs">
          <div className="flex flex-wrap items-center gap-5 font-mono tabular-nums">
            <span className="font-semibold text-slate-900">
              {report.summaryCounts.total} Matching Entries
            </span>
            <span className="text-emerald-700">
              {report.summaryCounts.completed} Completed
            </span>
            <span className="text-amber-700">
              {report.summaryCounts.inProgress} In Progress
            </span>
            <span className="text-red-700">
              {report.summaryCounts.blocked} Blocked
            </span>
            {report.summaryCounts.adminAttributed > 0 && (
              <span className="text-blue-700">
                {report.summaryCounts.adminAttributed} Logged by Admin
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={clearAllFilters}
            className="text-xs font-medium text-blue-700 hover:underline"
          >
            Clear Filters
          </button>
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

      {/* Paginated Report Table */}
      <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        {loading && !report ? (
          <div className="p-6 space-y-3 animate-pulse">
            <div className="h-6 w-full rounded bg-slate-100" />
            <div className="h-10 w-full rounded bg-slate-100" />
            <div className="h-10 w-full rounded bg-slate-100" />
          </div>
        ) : !report || report.rows.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">
            No work entries match the selected filters.
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-200 bg-slate-50 text-xs text-slate-500">
                  <tr>
                    {orderedVisibleColumns.map((col) => {
                      const sortableField = SORTABLE_COLUMN_FIELD[col.columnId];
                      const isActiveSort = sortableField === sortBy;
                      return (
                        <th
                          key={col.columnId}
                          style={
                            col.width ? { minWidth: `${col.width}px` } : undefined
                          }
                          className="px-4 py-3 font-medium whitespace-nowrap"
                        >
                          {sortableField ? (
                            <button
                              type="button"
                              onClick={() => handleSortHeader(col.columnId)}
                              className="inline-flex items-center gap-1 hover:text-slate-900"
                            >
                              <span>{COLUMN_LABELS[col.columnId]}</span>
                              {isActiveSort && (
                                <span className="font-mono text-[10px]">
                                  {sortDir === 'asc' ? '↑' : '↓'}
                                </span>
                              )}
                            </button>
                          ) : (
                            COLUMN_LABELS[col.columnId]
                          )}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {report.rows.map((row) => (
                    <tr key={row.workId} className="hover:bg-slate-50 align-top">
                      {orderedVisibleColumns.map((col) => {
                        switch (col.columnId) {
                          case 'workDate':
                            return (
                              <td
                                key={col.columnId}
                                className="px-4 py-3 font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap"
                              >
                                <div>{row.workDate}</div>
                                <div className="text-[11px] text-slate-400">
                                  {row.workId}
                                </div>
                                {row.holidayNames && row.holidayNames.length > 0 && (
                                  <div className="font-sans text-[10px] font-semibold text-sky-700">
                                    Holiday: {row.holidayNames.join(', ')}
                                  </div>
                                )}
                              </td>
                            );
                          case 'project':
                            return (
                              <td
                                key={col.columnId}
                                className="px-4 py-3 text-xs font-medium text-slate-800 whitespace-nowrap"
                              >
                                {row.projectName}
                              </td>
                            );
                          case 'member':
                            return (
                              <td
                                key={col.columnId}
                                className="px-4 py-3 text-xs font-medium text-slate-900 whitespace-nowrap"
                              >
                                <div>{row.memberName}</div>
                                {row.isAdminAttributed && (
                                  <div className="text-[11px] font-normal text-blue-700">
                                    Logged by Admin
                                  </div>
                                )}
                              </td>
                            );
                          case 'summary':
                            return (
                              <td
                                key={col.columnId}
                                className="px-4 py-3 text-sm text-slate-900 max-w-md"
                              >
                                <div>{row.summary}</div>
                                {row.historicalCorrectionReason && (
                                  <div className="mt-1 text-[11px] text-amber-800">
                                    Correction: {row.historicalCorrectionReason}
                                  </div>
                                )}
                                {row.isHolidayException && (
                                  <div className="mt-1 text-[11px] text-sky-800">
                                    Holiday Exception:{' '}
                                    {row.holidayExceptionReason ||
                                      'Authorized Admin exception'}
                                  </div>
                                )}
                              </td>
                            );
                          case 'details':
                            return (
                              <td
                                key={col.columnId}
                                className="px-4 py-3 text-xs text-slate-600 max-w-md"
                              >
                                <p className="line-clamp-3">
                                  {row.details || '—'}
                                </p>
                              </td>
                            );
                          case 'category':
                            return (
                              <td
                                key={col.columnId}
                                className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap"
                              >
                                {row.category}
                              </td>
                            );
                          case 'status':
                            return (
                              <td key={col.columnId} className="px-4 py-3">
                                <StatusText status={row.status} />
                              </td>
                            );
                          case 'sprint':
                            return (
                              <td
                                key={col.columnId}
                                className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap"
                              >
                                {row.sprintName || '—'}
                              </td>
                            );
                          case 'adoReference':
                            return (
                              <td
                                key={col.columnId}
                                className="px-4 py-3 text-xs whitespace-nowrap"
                              >
                                {row.adoReference ? (
                                  isHttpUrl(row.adoReference) ? (
                                    <a
                                      href={row.adoReference}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="inline-flex items-center gap-1 font-mono text-blue-700 hover:underline"
                                    >
                                      <span>Open ADO</span>
                                      <ExternalLink className="h-3 w-3" />
                                    </a>
                                  ) : (
                                    <span className="font-mono text-slate-700">
                                      {row.adoReference}
                                    </span>
                                  )
                                ) : (
                                  <span className="text-slate-400">—</span>
                                )}
                              </td>
                            );
                          case 'createdBy':
                            return (
                              <td
                                key={col.columnId}
                                className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap"
                              >
                                <span className="font-mono">{row.createdBy}</span>
                                {row.isAdminAttributed && (
                                  <span className="ml-1.5 text-blue-700">
                                    (Admin)
                                  </span>
                                )}
                              </td>
                            );
                          case 'createdAt':
                            return (
                              <td
                                key={col.columnId}
                                className="px-4 py-3 font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap"
                              >
                                {formatUtcInTimezone(
                                  row.createdAt,
                                  data.systemSettings.timezone
                                )}
                              </td>
                            );
                          case 'updatedAt':
                            return (
                              <td
                                key={col.columnId}
                                className="px-4 py-3 font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap"
                              >
                                {formatUtcInTimezone(
                                  row.updatedAt,
                                  data.systemSettings.timezone
                                )}
                              </td>
                            );
                        }
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Pagination Footer */}
            <div className="flex flex-wrap items-center justify-between gap-4 border-t border-slate-200 bg-slate-50/50 px-5 py-3 text-xs text-slate-600">
              <div className="flex items-center gap-3">
                <span className="font-mono tabular-nums">
                  Page {report.page} of {report.totalPages} ({report.totalCount}{' '}
                  rows)
                </span>
                <select
                  aria-label="Rows per page"
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value));
                    setPage(1);
                  }}
                  className="rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                >
                  <option value={10}>10 / page</option>
                  <option value={25}>25 / page</option>
                  <option value={50}>50 / page</option>
                  <option value={100}>100 / page</option>
                </select>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={report.page <= 1 || loading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-1 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span>Previous</span>
                </button>
                <button
                  type="button"
                  disabled={report.page >= report.totalPages || loading}
                  onClick={() =>
                    setPage((p) => Math.min(report.totalPages, p + 1))
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-1 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                >
                  <span>Next</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
};
