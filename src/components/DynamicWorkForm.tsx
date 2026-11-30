import React, { useEffect, useMemo, useState } from 'react';
import { UserCheck } from 'lucide-react';
import type {
  FieldValue,
  HolidayRecord,
  ProjectMembership,
  ProjectSummary,
  SprintOverviewSummary,
  UserRecord,
  WorkEntry,
  WorkFieldDefinition,
  WorkFieldOption,
} from '../types';
import {
  diffDaysIsoDate,
  getHolidaysForDate,
  getSprintForDate,
  isWeekendDate,
} from '../../shared/workCalendar';
import type { EffectiveProjectConfig } from '../lib/api';

export interface DynamicWorkSubmitExtra {
  workDate: string;
  targetUserId?: string;
  historicalCorrectionReason?: string;
}

interface DynamicWorkFormProps {
  projects: ProjectSummary[];
  initialProjectId: string;
  initialWorkDate?: string;
  todayInTz?: string;
  projectConfigs: Record<string, EffectiveProjectConfig>;
  fallbackFields: WorkFieldDefinition[];
  fallbackOptions: WorkFieldOption[];
  sprints: SprintOverviewSummary[];
  holidays?: HolidayRecord[];
  currentUser?: UserRecord;
  users?: UserRecord[];
  projectMemberships?: ProjectMembership[];
  memberMaxBackdateDays?: number;
  allowAdminHistoricalCorrection?: boolean;
  initialEntry?: WorkEntry | null;
  relatedEntries?: WorkEntry[];
  isPreviewMode?: boolean;
  allowAttribution?: boolean;
  busy?: boolean;
  error?: string | null;
  onSubmit: (
    projectId: string,
    fieldValues: Record<string, FieldValue>,
    relatedWorkId?: string,
    extra?: DynamicWorkSubmitExtra
  ) => Promise<void>;
  onCancel: () => void;
}

export const DynamicWorkForm: React.FC<DynamicWorkFormProps> = ({
  projects,
  initialProjectId,
  initialWorkDate,
  todayInTz = '',
  projectConfigs,
  fallbackFields,
  fallbackOptions,
  sprints,
  holidays = [],
  currentUser,
  users = [],
  projectMemberships = [],
  memberMaxBackdateDays = 30,
  allowAdminHistoricalCorrection = true,
  initialEntry,
  relatedEntries = [],
  isPreviewMode = false,
  allowAttribution = false,
  busy = false,
  error,
  onSubmit,
  onCancel,
}) => {
  const assignableProjects = useMemo(
    () =>
      projects.filter((p) => {
        if (p.status !== 'Active') return false;
        if (allowAttribution && currentUser?.role === 'ADMIN') return p.canManage;
        return true;
      }),
    [projects, allowAttribution, currentUser?.role]
  );

  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    initialEntry?.projectId ||
      (assignableProjects.some((p) => p.projectId === initialProjectId)
        ? initialProjectId
        : assignableProjects[0]?.projectId || '')
  );

  const [workDate, setWorkDate] = useState<string>(
    initialEntry?.workDate || initialWorkDate || todayInTz
  );

  // Admin Attribution Mode ("Add Work for Myself" vs "Add Work for Team Member")
  const canAttribute =
    !isPreviewMode &&
    !initialEntry &&
    allowAttribution &&
    (currentUser?.role === 'ADMIN' || currentUser?.role === 'SUPER_ADMIN');

  const [attributionMode, setAttributionMode] = useState<'self' | 'member'>(
    'self'
  );
  const [targetUserId, setTargetUserId] = useState<string>('');
  const [historicalCorrectionReason, setHistoricalCorrectionReason] =
    useState<string>(initialEntry?.historicalCorrectionReason || '');

  useEffect(() => {
    if (!initialEntry && initialWorkDate) {
      setWorkDate(initialWorkDate);
    }
  }, [initialEntry, initialWorkDate]);

  const eligibleProjectMembers = useMemo(() => {
    if (!selectedProjectId) return [];
    const activeIds = new Set(
      projectMemberships
        .filter(
          (m) =>
            m.projectId === selectedProjectId &&
            m.membershipStatus === 'Active'
        )
        .map((m) => m.userId)
    );
    return users.filter(
      (u) =>
        u.status === 'Active' &&
        u.userId !== currentUser?.userId &&
        (currentUser?.role === 'SUPER_ADMIN' || activeIds.has(u.userId))
    );
  }, [selectedProjectId, projectMemberships, users, currentUser]);

  useEffect(() => {
    if (
      attributionMode === 'member' &&
      !eligibleProjectMembers.some((u) => u.userId === targetUserId)
    ) {
      setTargetUserId(eligibleProjectMembers[0]?.userId || '');
    }
  }, [attributionMode, eligibleProjectMembers, targetUserId]);

  const effectiveConfig = useMemo(() => {
    const cfg = projectConfigs[selectedProjectId];
    if (cfg) return cfg;
    return {
      version: 1,
      fields: fallbackFields,
      options: fallbackOptions,
      isProjectOverride: false,
    };
  }, [projectConfigs, selectedProjectId, fallbackFields, fallbackOptions]);

  const activeFields = useMemo(
    () =>
      effectiveConfig.fields
        .filter((f) => f.active && !f.archived)
        .sort((a, b) => a.displayOrder - b.displayOrder),
    [effectiveConfig.fields]
  );

  const options = effectiveConfig.options;

  const projectSprints = useMemo(
    () =>
      sprints.filter(
        (s) => s.projectId === selectedProjectId && s.status !== 'Archived'
      ),
    [sprints, selectedProjectId]
  );

  const projectRelatedEntries = useMemo(
    () => relatedEntries.filter((w) => w.projectId === selectedProjectId),
    [relatedEntries, selectedProjectId]
  );

  const [values, setValues] = useState<Record<string, FieldValue>>({});
  const [relatedWorkId, setRelatedWorkId] = useState(
    initialEntry?.relatedWorkId || ''
  );
  const [localError, setLocalError] = useState<string | null>(null);

  const matchingDateSprint = useMemo(() => {
    if (!selectedProjectId || !workDate) return undefined;
    return getSprintForDate(projectSprints, selectedProjectId, workDate);
  }, [projectSprints, selectedProjectId, workDate]);

  useEffect(() => {
    setValues((prev) => {
      const next: Record<string, FieldValue> = {};
      for (const f of activeFields) {
        if (initialEntry && initialEntry.fieldValues[f.fieldId] !== undefined) {
          next[f.fieldId] = initialEntry.fieldValues[f.fieldId];
        } else if (
          f.systemRole === 'sprint' &&
          !initialEntry &&
          matchingDateSprint &&
          matchingDateSprint.status === 'Active'
        ) {
          next[f.fieldId] = matchingDateSprint.sprintId;
        } else if (prev[f.fieldId] !== undefined && !initialEntry) {
          next[f.fieldId] = prev[f.fieldId];
        } else if (f.defaultValue !== undefined) {
          next[f.fieldId] = f.defaultValue;
        } else if (f.fieldType === 'checkbox') {
          next[f.fieldId] = false;
        } else if (f.fieldType === 'multi_select') {
          next[f.fieldId] = [];
        } else {
          next[f.fieldId] = '';
        }
      }
      return next;
    });
    if (initialEntry) {
      setRelatedWorkId(initialEntry.relatedWorkId || '');
    }
    setLocalError(null);
  }, [initialEntry, selectedProjectId, activeFields, matchingDateSprint]);

  const sprintField = useMemo(
    () => activeFields.find((f) => f.systemRole === 'sprint'),
    [activeFields]
  );
  const chosenSprintId = sprintField
    ? String(values[sprintField.fieldId] || '')
    : '';
  const chosenSprint = useMemo(
    () =>
      projectSprints.find((s) => s.sprintId === chosenSprintId) ||
      matchingDateSprint,
    [projectSprints, chosenSprintId, matchingDateSprint]
  );

  const isPausedSprint = chosenSprint?.status === 'Paused';
  const isClosedSprint = chosenSprint?.status === 'Closed';
  const isAdminOrSuper =
    currentUser?.role === 'ADMIN' || currentUser?.role === 'SUPER_ADMIN';
  const requiresCorrectionReason =
    !isPreviewMode &&
    Boolean(isClosedSprint && isAdminOrSuper && allowAdminHistoricalCorrection);

  const holidaysOnWorkDate = useMemo(
    () =>
      workDate ? getHolidaysForDate(holidays, workDate, selectedProjectId) : [],
    [holidays, workDate, selectedProjectId]
  );
  const isWeekendWorkDate = workDate ? isWeekendDate(workDate) : false;
  const backdateDays =
    workDate && todayInTz && workDate <= todayInTz
      ? diffDaysIsoDate(workDate, todayInTz)
      : 0;
  const exceedsMemberBackdateLimit =
    !isPreviewMode &&
    currentUser?.role === 'MEMBER' &&
    backdateDays > memberMaxBackdateDays;

  const setFieldVal = (fieldId: string, val: FieldValue) => {
    setValues((prev) => ({ ...prev, [fieldId]: val }));
  };

  const toggleMultiOption = (fieldId: string, optVal: string) => {
    setValues((prev) => {
      const current = Array.isArray(prev[fieldId])
        ? (prev[fieldId] as string[])
        : [];
      const next = current.includes(optVal)
        ? current.filter((v) => v !== optVal)
        : [...current, optVal];
      return { ...prev, [fieldId]: next };
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);

    if (!selectedProjectId) {
      setLocalError('Select an assigned project before saving your work entry.');
      return;
    }

    if (!workDate) {
      setLocalError('Select a valid work date.');
      return;
    }

    if (todayInTz && workDate > todayInTz) {
      setLocalError(`Cannot log work for a future date (${workDate}).`);
      return;
    }

    if (exceedsMemberBackdateLimit) {
      setLocalError(
        `Members can backdate entries up to ${memberMaxBackdateDays} days. Contact a Project Admin to record older entries.`
      );
      return;
    }

    if (canAttribute && attributionMode === 'member' && !targetUserId) {
      setLocalError('Select a team member to attribute this work entry to.');
      return;
    }

    if (isPausedSprint) {
      setLocalError(
        `Sprint "${chosenSprint?.name}" is currently Paused and cannot accept work entries until resumed.`
      );
      return;
    }

    if (
      requiresCorrectionReason &&
      historicalCorrectionReason.trim().length < 5
    ) {
      setLocalError(
        'A historical correction reason (at least 5 characters) is required when logging or updating work in a Closed sprint.'
      );
      return;
    }

    for (const f of activeFields) {
      const val = values[f.fieldId];
      if (f.fieldType === 'checkbox') {
        if (f.required && val !== true) {
          setLocalError(`${f.label} is required.`);
          return;
        }
        continue;
      }
      if (f.fieldType === 'multi_select') {
        const arr = Array.isArray(val) ? val : [];
        if (f.required && arr.length === 0) {
          setLocalError(`${f.label} requires at least one selection.`);
          return;
        }
        continue;
      }
      if (f.fieldType === 'number') {
        const isEmpty = val === undefined || val === '' || val === null;
        if (f.required && isEmpty) {
          setLocalError(`${f.label} is required.`);
          return;
        }
        if (!isEmpty) {
          const num = Number(val);
          if (Number.isNaN(num)) {
            setLocalError(`${f.label} must be a valid number.`);
            return;
          }
          if (f.validation?.min !== undefined && num < f.validation.min) {
            setLocalError(`${f.label} must be at least ${f.validation.min}.`);
            return;
          }
          if (f.validation?.max !== undefined && num > f.validation.max) {
            setLocalError(`${f.label} must be at most ${f.validation.max}.`);
            return;
          }
        }
        continue;
      }

      const str = typeof val === 'string' ? val.trim() : '';
      if (f.required && !str) {
        setLocalError(`${f.label} is required.`);
        return;
      }
      if (str && f.validation?.minLength && str.length < f.validation.minLength) {
        setLocalError(
          `${f.label} must be at least ${f.validation.minLength} characters.`
        );
        return;
      }
      if (str && f.validation?.maxLength && str.length > f.validation.maxLength) {
        setLocalError(
          `${f.label} must be at most ${f.validation.maxLength} characters.`
        );
        return;
      }
    }

    await onSubmit(selectedProjectId, values, relatedWorkId || undefined, {
      workDate,
      targetUserId:
        canAttribute && attributionMode === 'member' ? targetUserId : undefined,
      historicalCorrectionReason: requiresCorrectionReason
        ? historicalCorrectionReason.trim()
        : undefined,
    });
  };

  const displayError = localError || error;

  if (assignableProjects.length === 0) {
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50 p-6 space-y-3">
        <h2 className="font-display text-base font-semibold text-amber-950">
          No Assigned Active Projects
        </h2>
        <p className="text-sm text-amber-900">
          Work entries must belong to an active project. Accept a pending project
          invitation in My Projects or contact your Admin/Super Admin to assign you to a
          project.
        </p>
        <div>
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md border border-amber-300 bg-white px-4 py-2 text-xs font-medium text-amber-900 hover:bg-amber-100"
          >
            Close
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm space-y-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3.5">
        <div>
          <h2 className="font-display text-base font-semibold text-slate-900">
            {initialEntry
              ? `Edit Work Entry (${initialEntry.workId})`
              : canAttribute && attributionMode === 'member'
              ? 'Add Work Entry for Team Member'
              : 'Add Work Entry'}
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Form v{effectiveConfig.version}{' '}
            {effectiveConfig.isProjectOverride
              ? '· Project-specific configuration'
              : '· Global default configuration'}
          </p>
        </div>
        {isPreviewMode && (
          <span className="text-xs font-medium text-amber-800">
            Preview Form Simulation
          </span>
        )}
      </div>

      {displayError && (
        <div
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800"
        >
          {displayError}
        </div>
      )}

      {/* Admin Work Attribution Toggle (§7.1) */}
      {canAttribute && (
        <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-800">
              <UserCheck className="h-4 w-4 text-blue-700" />
              <span>Work Ownership</span>
            </div>
            <div className="flex rounded-lg bg-slate-200/70 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setAttributionMode('self')}
                className={`rounded-md px-3 py-1 font-medium transition-colors ${
                  attributionMode === 'self'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Add Work for Myself
              </button>
              <button
                type="button"
                onClick={() => setAttributionMode('member')}
                className={`rounded-md px-3 py-1 font-medium transition-colors ${
                  attributionMode === 'member'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Add Work for Team Member
              </button>
            </div>
          </div>

          {attributionMode === 'member' && (
            <div>
              <label
                htmlFor="work-member-select"
                className="block text-xs font-medium text-slate-700"
              >
                Team Member (Work Owner) *
              </label>
              {eligibleProjectMembers.length === 0 ? (
                <p className="mt-1 text-xs text-amber-800">
                  No other active members assigned to this project.
                </p>
              ) : (
                <select
                  id="work-member-select"
                  required
                  value={targetUserId}
                  onChange={(e) => setTargetUserId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                >
                  {eligibleProjectMembers.map((u) => (
                    <option key={u.userId} value={u.userId}>
                      {u.name} ({u.email || u.role})
                    </option>
                  ))}
                </select>
              )}
              <p className="mt-1 text-[11px] text-slate-500">
                Entry will count under the selected member&apos;s work and team calendar while recording you ({currentUser?.name}) as the Admin creator in the audit log.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Mandatory Project Selection & Work Date */}
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label
            htmlFor="work-project-select"
            className="block text-xs font-semibold text-slate-800"
          >
            Project *
          </label>
          <select
            id="work-project-select"
            required
            disabled={!!initialEntry}
            value={selectedProjectId}
            onChange={(e) => {
              setSelectedProjectId(e.target.value);
              setRelatedWorkId('');
            }}
            className="mt-1.5 w-full rounded-lg border border-slate-300 bg-slate-50/50 px-3 py-2 text-sm font-medium text-slate-900 focus:border-blue-600 focus:bg-white focus:outline-none disabled:opacity-60"
          >
            {assignableProjects.map((p) => (
              <option key={p.projectId} value={p.projectId}>
                {p.name}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label
            htmlFor="work-date-input"
            className="block text-xs font-semibold text-slate-800"
          >
            Work Date *
          </label>
          <input
            id="work-date-input"
            type="date"
            required
            max={todayInTz || undefined}
            value={workDate}
            onChange={(e) => setWorkDate(e.target.value)}
            className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
          />
          <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
            {currentUser?.role === 'MEMBER' && (
              <span>Backdate limit: {memberMaxBackdateDays} days</span>
            )}
            {isWeekendWorkDate && (
              <span className="font-medium text-amber-700">
                Weekend (Sat/Sun — Non-Working Day)
              </span>
            )}
            {holidaysOnWorkDate.length > 0 && (
              <span className="font-medium text-sky-700">
                Holiday: {holidaysOnWorkDate.map((h) => h.name).join(', ')}
              </span>
            )}
          </div>
        </div>
      </div>

      {isPausedSprint && (
        <div className="rounded-lg border border-orange-200 bg-orange-50 px-3.5 py-2.5 text-xs text-orange-900">
          Sprint &ldquo;{chosenSprint?.name}&rdquo; is <strong>Paused</strong>. Resume the sprint or choose another sprint before saving.
        </div>
      )}

      {requiresCorrectionReason && (
        <div className="rounded-lg border border-amber-200 bg-amber-50/80 p-3.5 space-y-1.5">
          <label
            htmlFor="historical-correction-reason"
            className="block text-xs font-semibold text-amber-950"
          >
            Closed Sprint Correction Reason *
          </label>
          <input
            id="historical-correction-reason"
            type="text"
            required
            minLength={5}
            value={historicalCorrectionReason}
            onChange={(e) => setHistoricalCorrectionReason(e.target.value)}
            placeholder="Reason for recording or adjusting an entry inside a Closed sprint..."
            className="w-full rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs text-slate-900"
          />
          <p className="text-[11px] text-amber-900">
            Logged to the permanent Audit Ledger because sprint &ldquo;{chosenSprint?.name}&rdquo; is Closed.
          </p>
        </div>
      )}

      {isClosedSprint && !isAdminOrSuper && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800">
          Sprint &ldquo;{chosenSprint?.name}&rdquo; is Closed. Members cannot add or modify work inside closed sprints; ask a Project Admin if a historical correction is needed.
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        {activeFields.map((field) => {
          const val = values[field.fieldId];
          const fieldOpts = options
            .filter((o) => o.fieldId === field.fieldId && o.active)
            .sort((a, b) => a.displayOrder - b.displayOrder);
          const isWide =
            field.fieldType === 'long_text' ||
            field.fieldType === 'multi_select';

          return (
            <div key={field.fieldId} className={isWide ? 'sm:col-span-2' : ''}>
              <label
                htmlFor={`dyn-${field.fieldId}`}
                className="block text-xs font-medium text-slate-700"
              >
                {field.label}
                {field.required && <span className="ml-1 text-red-600">*</span>}
              </label>

              {field.systemRole === 'sprint' ? (
                <select
                  id={`dyn-${field.fieldId}`}
                  required={field.required}
                  value={typeof val === 'string' ? val : ''}
                  onChange={(e) => setFieldVal(field.fieldId, e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                >
                  <option value="">
                    {field.placeholder || 'Auto / Current Sprint'}
                  </option>
                  {projectSprints.map((s) => (
                    <option key={s.sprintId} value={s.sprintId}>
                      {s.name} ({s.status}) · {s.startDate} to {s.endDate}
                    </option>
                  ))}
                </select>
              ) : field.fieldType === 'short_text' ? (
                <input
                  id={`dyn-${field.fieldId}`}
                  type="text"
                  required={field.required}
                  placeholder={field.placeholder}
                  value={typeof val === 'string' ? val : ''}
                  onChange={(e) => setFieldVal(field.fieldId, e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                />
              ) : field.fieldType === 'long_text' ? (
                <textarea
                  id={`dyn-${field.fieldId}`}
                  rows={3}
                  required={field.required}
                  placeholder={field.placeholder}
                  value={typeof val === 'string' ? val : ''}
                  onChange={(e) => setFieldVal(field.fieldId, e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                />
              ) : field.fieldType === 'dropdown' ? (
                <select
                  id={`dyn-${field.fieldId}`}
                  required={field.required}
                  value={typeof val === 'string' ? val : ''}
                  onChange={(e) => setFieldVal(field.fieldId, e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                >
                  <option value="">
                    {field.placeholder || 'Select an option'}
                  </option>
                  {fieldOpts.map((opt) => (
                    <option key={opt.optionId} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              ) : field.fieldType === 'radio' ? (
                <div className="mt-2 flex flex-wrap gap-4">
                  {fieldOpts.map((opt) => (
                    <label
                      key={opt.optionId}
                      className="inline-flex items-center gap-2 text-sm text-slate-700"
                    >
                      <input
                        type="radio"
                        name={`radio-${field.fieldId}`}
                        value={opt.value}
                        checked={val === opt.value}
                        onChange={() => setFieldVal(field.fieldId, opt.value)}
                        className="accent-blue-700"
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                </div>
              ) : field.fieldType === 'multi_select' ? (
                <div className="mt-2 flex flex-wrap gap-2">
                  {fieldOpts.map((opt) => {
                    const selected =
                      Array.isArray(val) && val.includes(opt.value);
                    return (
                      <button
                        key={opt.optionId}
                        type="button"
                        onClick={() =>
                          toggleMultiOption(field.fieldId, opt.value)
                        }
                        className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                          selected
                            ? 'border-blue-700 bg-blue-50 text-blue-800'
                            : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              ) : field.fieldType === 'checkbox' ? (
                <label className="mt-2 inline-flex items-center gap-2 text-sm text-slate-700">
                  <input
                    id={`dyn-${field.fieldId}`}
                    type="checkbox"
                    checked={Boolean(val)}
                    onChange={(e) =>
                      setFieldVal(field.fieldId, e.target.checked)
                    }
                    className="rounded border-slate-300 accent-blue-700"
                  />
                  <span>{field.placeholder || 'Yes'}</span>
                </label>
              ) : field.fieldType === 'date' ? (
                <input
                  id={`dyn-${field.fieldId}`}
                  type="date"
                  required={field.required}
                  value={typeof val === 'string' ? val : ''}
                  onChange={(e) => setFieldVal(field.fieldId, e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm"
                />
              ) : field.fieldType === 'url' ? (
                <input
                  id={`dyn-${field.fieldId}`}
                  type="url"
                  required={field.required}
                  placeholder={field.placeholder || 'https://...'}
                  value={typeof val === 'string' ? val : ''}
                  onChange={(e) => setFieldVal(field.fieldId, e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              ) : (
                <input
                  id={`dyn-${field.fieldId}`}
                  type="number"
                  required={field.required}
                  placeholder={field.placeholder}
                  value={
                    typeof val === 'number' || typeof val === 'string'
                      ? val
                      : ''
                  }
                  onChange={(e) =>
                    setFieldVal(
                      field.fieldId,
                      e.target.value === '' ? '' : Number(e.target.value)
                    )
                  }
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm"
                />
              )}

              {field.helpText && (
                <p className="mt-1 text-xs text-slate-500">{field.helpText}</p>
              )}
            </div>
          );
        })}

        {projectRelatedEntries.length > 0 && (
          <div className="sm:col-span-2">
            <label
              htmlFor="related-work-select"
              className="block text-xs font-medium text-slate-700"
            >
              Follow-Up Reference to Earlier Entry in Project (Optional)
            </label>
            <select
              id="related-work-select"
              value={relatedWorkId}
              onChange={(e) => setRelatedWorkId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
            >
              <option value="">None</option>
              {projectRelatedEntries.slice(0, 25).map((r) => (
                <option key={r.workId} value={r.workId}>
                  {r.workId} ({r.workDate}) — {r.summary.slice(0, 80)}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-4">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={
            busy ||
            isPausedSprint ||
            (isClosedSprint && !isAdminOrSuper) ||
            exceedsMemberBackdateLimit
          }
          className="rounded-lg bg-blue-700 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-800 disabled:opacity-60"
        >
          {busy
            ? 'Saving...'
            : isPreviewMode
            ? 'Test & Preview Save'
            : initialEntry
            ? 'Save Changes'
            : 'Save Work Entry'}
        </button>
      </div>
    </form>
  );
};
