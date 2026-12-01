import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarOff,
  ChevronDown,
  ChevronRight,
  Search,
  UserCheck,
} from 'lucide-react';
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
import { createIdempotencyKey, type EffectiveProjectConfig } from '../lib/api';

const LAST_WORK_PROJECT_KEY = 'dayflow.lastWorkProjectId';

export interface DynamicWorkSubmitExtra {
  workDate: string;
  targetUserId?: string;
  historicalCorrectionReason?: string;
  holidayExceptionReason?: string;
  idempotencyKey: string;
  addAnother?: boolean;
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

function getInitialProjectSelection(
  assignableProjects: ProjectSummary[],
  initialEntry?: WorkEntry | null,
  initialProjectId?: string
): string {
  if (initialEntry?.projectId) return initialEntry.projectId;
  if (
    initialProjectId &&
    assignableProjects.some((p) => p.projectId === initialProjectId)
  ) {
    return initialProjectId;
  }
  try {
    const remembered = window.localStorage.getItem(LAST_WORK_PROJECT_KEY);
    if (
      remembered &&
      assignableProjects.some((p) => p.projectId === remembered)
    ) {
      return remembered;
    }
  } catch {
    // ignore storage errors
  }
  return assignableProjects[0]?.projectId || '';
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

  const [selectedProjectId, setSelectedProjectId] = useState<string>(() =>
    getInitialProjectSelection(assignableProjects, initialEntry, initialProjectId)
  );
  const [projectSearch, setProjectSearch] = useState('');
  const [sprintSearch, setSprintSearch] = useState('');

  const [workDate, setWorkDate] = useState<string>(
    initialEntry?.workDate || initialWorkDate || todayInTz
  );
  const hasManualWorkDateRef = useRef(Boolean(initialEntry));
  const hasManualSprintRef = useRef(Boolean(initialEntry));
  const inFlightRef = useRef(false);
  const formRef = useRef<HTMLFormElement | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    createIdempotencyKey()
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
  const [holidayExceptionReason, setHolidayExceptionReason] = useState<string>(
    initialEntry?.holidayExceptionReason || ''
  );

  useEffect(() => {
    if (!initialEntry && initialWorkDate && !hasManualWorkDateRef.current) {
      setWorkDate(initialWorkDate);
    }
  }, [initialEntry, initialWorkDate]);

  useEffect(() => {
    if (!initialEntry && selectedProjectId) {
      try {
        window.localStorage.setItem(LAST_WORK_PROJECT_KEY, selectedProjectId);
      } catch {
        // ignore storage errors
      }
    }
  }, [initialEntry, selectedProjectId]);

  const filteredAssignableProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    if (!q) return assignableProjects;
    const matches = assignableProjects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.projectId.toLowerCase().includes(q)
    );
    // Keep current selection in list so value never disappears
    if (
      selectedProjectId &&
      !matches.some((p) => p.projectId === selectedProjectId)
    ) {
      const curr = assignableProjects.find(
        (p) => p.projectId === selectedProjectId
      );
      if (curr) return [curr, ...matches];
    }
    return matches;
  }, [assignableProjects, projectSearch, selectedProjectId]);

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

  // Split fields into Core (always visible) vs Optional (collapsible Additional Details)
  const { coreFields, optionalFields } = useMemo(() => {
    const core: WorkFieldDefinition[] = [];
    const optional: WorkFieldDefinition[] = [];
    for (const f of activeFields) {
      const isCore =
        f.required ||
        f.systemRole === 'summary' ||
        f.systemRole === 'category' ||
        f.systemRole === 'status';
      if (isCore) core.push(f);
      else optional.push(f);
    }
    return { coreFields: core, optionalFields: optional };
  }, [activeFields]);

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

  const [showAdditionalDetails, setShowAdditionalDetails] = useState(() => {
    if (!initialEntry) return false;
    return Boolean(initialEntry.relatedWorkId);
  });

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
        } else if (f.systemRole === 'sprint' && !initialEntry) {
          if (hasManualSprintRef.current && prev[f.fieldId] !== undefined) {
            next[f.fieldId] = prev[f.fieldId];
          } else if (
            matchingDateSprint &&
            matchingDateSprint.status === 'Active'
          ) {
            next[f.fieldId] = matchingDateSprint.sprintId;
          } else {
            next[f.fieldId] = prev[f.fieldId] ?? '';
          }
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
      const hasOptionalFilled = optionalFields.some((f) => {
        if (f.systemRole === 'sprint') return false;
        const val = initialEntry.fieldValues[f.fieldId];
        return (
          val !== undefined &&
          val !== '' &&
          val !== false &&
          (!Array.isArray(val) || val.length > 0)
        );
      });
      if (hasOptionalFilled || initialEntry.relatedWorkId) {
        setShowAdditionalDetails(true);
      }
    }
    setLocalError(null);
  }, [
    initialEntry,
    selectedProjectId,
    activeFields,
    optionalFields,
    matchingDateSprint,
  ]);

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

  const filteredProjectSprints = useMemo(() => {
    const q = sprintSearch.trim().toLowerCase();
    if (!q) return projectSprints;
    const matches = projectSprints.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.status.toLowerCase().includes(q) ||
        s.startDate.includes(q)
    );
    if (
      chosenSprintId &&
      !matches.some((s) => s.sprintId === chosenSprintId)
    ) {
      const curr = projectSprints.find((s) => s.sprintId === chosenSprintId);
      if (curr) return [curr, ...matches];
    }
    return matches;
  }, [projectSprints, sprintSearch, chosenSprintId]);

  const isPausedSprint = chosenSprint?.status === 'Paused';
  const isClosedSprint = chosenSprint?.status === 'Closed';
  const isAdminOrSuper =
    currentUser?.role === 'ADMIN' || currentUser?.role === 'SUPER_ADMIN';
  const effectiveIsAdminOrSuper = !isPreviewMode && isAdminOrSuper;

  const requiresCorrectionReason =
    !isPreviewMode &&
    Boolean(isClosedSprint && isAdminOrSuper && allowAdminHistoricalCorrection);

  const holidaysOnWorkDate = useMemo(
    () =>
      workDate ? getHolidaysForDate(holidays, workDate, selectedProjectId) : [],
    [holidays, workDate, selectedProjectId]
  );
  const isHolidayOnWorkDate = holidaysOnWorkDate.length > 0;
  const isBlockedHolidayForMember =
    isHolidayOnWorkDate && !effectiveIsAdminOrSuper;
  const requiresHolidayExceptionReason =
    isHolidayOnWorkDate && effectiveIsAdminOrSuper;

  const isWeekendWorkDate = workDate ? isWeekendDate(workDate) : false;
  const backdateDays =
    workDate && todayInTz && workDate <= todayInTz
      ? diffDaysIsoDate(workDate, todayInTz)
      : 0;
  const exceedsMemberBackdateLimit =
    !isPreviewMode &&
    currentUser?.role === 'MEMBER' &&
    backdateDays > memberMaxBackdateDays;

  const setFieldVal = (fieldId: string, val: FieldValue, isSprint = false) => {
    if (isSprint) {
      hasManualSprintRef.current = true;
    }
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

  const resetForNextEntry = () => {
    const next: Record<string, FieldValue> = {};
    for (const f of activeFields) {
      if (f.systemRole === 'sprint') {
        next[f.fieldId] =
          matchingDateSprint && matchingDateSprint.status === 'Active'
            ? matchingDateSprint.sprintId
            : values[f.fieldId] || '';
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
    setValues(next);
    setRelatedWorkId('');
    setLocalError(null);
    setIdempotencyKey(createIdempotencyKey());
    window.setTimeout(() => {
      const firstInput = formRef.current?.querySelector<HTMLElement>(
        'input[data-core-input="true"], textarea[data-core-input="true"]'
      );
      firstInput?.focus();
    }, 30);
  };

  const performSubmit = async (addAnother: boolean) => {
    if (inFlightRef.current || busy) return;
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

    if (isBlockedHolidayForMember) {
      setLocalError(
        `Work logging is disabled on ${workDate} (${holidaysOnWorkDate
          .map((h) => h.name)
          .join(', ')}) because it is a configured holiday.`
      );
      return;
    }

    if (
      requiresHolidayExceptionReason &&
      holidayExceptionReason.trim().length < 5
    ) {
      setLocalError(
        'Provide a Holiday Work Exception Reason (at least 5 characters) to log work on a configured holiday.'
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

    inFlightRef.current = true;
    try {
      await onSubmit(selectedProjectId, values, relatedWorkId || undefined, {
        workDate,
        targetUserId:
          canAttribute && attributionMode === 'member' ? targetUserId : undefined,
        historicalCorrectionReason: requiresCorrectionReason
          ? historicalCorrectionReason.trim()
          : undefined,
        holidayExceptionReason: requiresHolidayExceptionReason
          ? holidayExceptionReason.trim()
          : undefined,
        idempotencyKey,
        addAnother,
      });

      if (addAnother) {
        resetForNextEntry();
      } else {
        setIdempotencyKey(createIdempotencyKey());
      }
    } finally {
      inFlightRef.current = false;
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void performSubmit(false);
  };

  const displayError = localError || error;

  const renderField = (field: WorkFieldDefinition, isCoreField: boolean) => {
    const val = values[field.fieldId];
    const fieldOpts = options
      .filter((o) => o.fieldId === field.fieldId && o.active)
      .sort((a, b) => a.displayOrder - b.displayOrder);
    const isWide =
      field.fieldType === 'long_text' ||
      field.fieldType === 'multi_select' ||
      field.systemRole === 'summary';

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
          <div className="mt-1 space-y-1.5">
            {projectSprints.length > 5 && (
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
                <input
                  type="text"
                  value={sprintSearch}
                  onChange={(e) => setSprintSearch(e.target.value)}
                  placeholder="Filter sprints..."
                  className="w-full rounded-md border border-slate-200 bg-slate-50 pl-8 pr-2.5 py-1 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none"
                />
              </div>
            )}
            <select
              id={`dyn-${field.fieldId}`}
              required={field.required}
              value={typeof val === 'string' ? val : ''}
              onChange={(e) => setFieldVal(field.fieldId, e.target.value, true)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
            >
              <option value="">
                {matchingDateSprint
                  ? `Auto-linked: ${matchingDateSprint.name} (${matchingDateSprint.status})`
                  : field.placeholder || 'None / Auto-link by work date'}
              </option>
              {filteredProjectSprints.map((s) => (
                <option key={s.sprintId} value={s.sprintId}>
                  {s.name} ({s.status}) · {s.startDate} to {s.endDate}
                </option>
              ))}
            </select>
          </div>
        ) : field.fieldType === 'short_text' ? (
          <input
            id={`dyn-${field.fieldId}`}
            data-core-input={isCoreField ? 'true' : undefined}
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
            data-core-input={isCoreField ? 'true' : undefined}
            rows={2}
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
              const selected = Array.isArray(val) && val.includes(opt.value);
              return (
                <button
                  key={opt.optionId}
                  type="button"
                  onClick={() => toggleMultiOption(field.fieldId, opt.value)}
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
              onChange={(e) => setFieldVal(field.fieldId, e.target.checked)}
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
              typeof val === 'number' || typeof val === 'string' ? val : ''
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
  };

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

  const submitDisabled =
    busy ||
    isPausedSprint ||
    (isClosedSprint && !isAdminOrSuper) ||
    exceedsMemberBackdateLimit ||
    isBlockedHolidayForMember;

  return (
    <form
      ref={formRef}
      onSubmit={handleSubmit}
      className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6 shadow-sm space-y-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
        <div>
          <h2 className="font-display text-base font-semibold text-slate-900">
            {initialEntry
              ? `Edit Work Entry (${initialEntry.workId})`
              : canAttribute && attributionMode === 'member'
              ? 'Log Work for Team Member'
              : 'Log Work'}
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            {chosenSprint
              ? `Sprint: ${chosenSprint.name} (${chosenSprint.status})`
              : 'Select project, work date, and core activity details.'}
          </p>
        </div>
        {isPreviewMode && (
          <span className="text-xs font-medium text-amber-800">
            Preview Simulation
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

      {/* Admin Work Attribution Toggle */}
      {canAttribute && (
        <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 space-y-3">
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
                For Myself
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
                For Team Member
              </button>
            </div>
          </div>

          {attributionMode === 'member' && (
            <div>
              <label
                htmlFor="work-member-select"
                className="block text-xs font-medium text-slate-700"
              >
                Team Member *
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
            </div>
          )}
        </div>
      )}

      {/* Step 1 & 2: Project & Work Date */}
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label
            htmlFor="work-project-select"
            className="block text-xs font-semibold text-slate-800"
          >
            Project *
          </label>
          {!initialEntry && assignableProjects.length > 5 && (
            <div className="relative mt-1.5">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
              <input
                type="text"
                value={projectSearch}
                onChange={(e) => setProjectSearch(e.target.value)}
                placeholder="Search projects..."
                className="w-full rounded-md border border-slate-200 bg-slate-50 pl-8 pr-2.5 py-1 text-xs text-slate-800 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none"
              />
            </div>
          )}
          <select
            id="work-project-select"
            required
            disabled={!!initialEntry}
            value={selectedProjectId}
            onChange={(e) => {
              setSelectedProjectId(e.target.value);
              setRelatedWorkId('');
              hasManualSprintRef.current = false;
            }}
            className="mt-1.5 w-full rounded-lg border border-slate-300 bg-slate-50/50 px-3 py-2 text-sm font-medium text-slate-900 focus:border-blue-600 focus:bg-white focus:outline-none disabled:opacity-60"
          >
            {filteredAssignableProjects.map((p) => (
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
            onChange={(e) => {
              hasManualWorkDateRef.current = true;
              setWorkDate(e.target.value);
            }}
            className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
          />
          <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
            {currentUser?.role === 'MEMBER' && (
              <span>Backdate limit: {memberMaxBackdateDays} days</span>
            )}
            {isWeekendWorkDate && (
              <span className="font-medium text-amber-700">
                Weekend (Sat/Sun)
              </span>
            )}
            {isHolidayOnWorkDate && (
              <span className="font-medium text-sky-700">
                Holiday: {holidaysOnWorkDate.map((h) => h.name).join(', ')}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Member Holiday Blocking Notice */}
      {isBlockedHolidayForMember && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-lg border border-sky-300 bg-sky-50 px-3.5 py-2.5 text-xs text-sky-950"
        >
          <CalendarOff className="mt-0.5 h-4 w-4 shrink-0 text-sky-700" />
          <div>
            <p className="font-semibold">
              Holiday — Work Logging Disabled ({workDate})
            </p>
            <p className="mt-0.5 text-sky-900">
              {holidaysOnWorkDate.map((h) => h.name).join(', ')}. Standard team members cannot log work on configured holidays. Select a working day or contact an Admin if an exception is needed.
            </p>
          </div>
        </div>
      )}

      {/* Admin Holiday Work Exception Input */}
      {requiresHolidayExceptionReason && (
        <div className="rounded-lg border border-sky-200 bg-sky-50/80 p-3.5 space-y-1.5">
          <label
            htmlFor="holiday-exception-reason"
            className="block text-xs font-semibold text-sky-950"
          >
            Holiday Work Exception Reason *
          </label>
          <input
            id="holiday-exception-reason"
            type="text"
            required
            minLength={5}
            value={holidayExceptionReason}
            onChange={(e) => setHolidayExceptionReason(e.target.value)}
            placeholder={`Reason for logging work on holiday (${holidaysOnWorkDate
              .map((h) => h.name)
              .join(', ')})...`}
            className="w-full rounded-md border border-sky-300 bg-white px-3 py-1.5 text-xs text-slate-900"
          />
          <p className="text-[11px] text-sky-900">
            Authorized Admin exception will be recorded in the permanent Audit Ledger.
          </p>
        </div>
      )}

      {isPausedSprint && (
        <div className="rounded-lg border border-orange-200 bg-orange-50 px-3.5 py-2.5 text-xs text-orange-900">
          Sprint &ldquo;{chosenSprint?.name}&rdquo; is <strong>Paused</strong>. Resume the sprint or choose another sprint under Additional Details before saving.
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
        </div>
      )}

      {isClosedSprint && !isAdminOrSuper && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800">
          Sprint &ldquo;{chosenSprint?.name}&rdquo; is Closed. Members cannot add or modify work inside closed sprints; ask a Project Admin if a historical correction is needed.
        </div>
      )}

      {/* Step 3: Core Work Details */}
      <div className="grid gap-4 sm:grid-cols-2">
        {coreFields.map((field) => renderField(field, true))}
      </div>

      {/* Collapsible Additional Details (Optional) */}
      {(optionalFields.length > 0 || projectRelatedEntries.length > 0) && (
        <div className="rounded-lg border border-slate-200 bg-slate-50/50">
          <button
            type="button"
            onClick={() => setShowAdditionalDetails((v) => !v)}
            aria-expanded={showAdditionalDetails}
            className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-semibold text-slate-700 hover:text-slate-900"
          >
            <span className="flex items-center gap-1.5">
              {showAdditionalDetails ? (
                <ChevronDown className="h-3.5 w-3.5 text-slate-500" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-slate-500" />
              )}
              <span>Additional Details (Optional)</span>
            </span>
            {!showAdditionalDetails && chosenSprint && (
              <span className="font-normal text-slate-500 truncate">
                Sprint: {chosenSprint.name}
              </span>
            )}
          </button>

          {showAdditionalDetails && (
            <div className="grid gap-4 border-t border-slate-200 bg-white p-4 rounded-b-lg sm:grid-cols-2">
              {optionalFields.map((field) => renderField(field, false))}

              {projectRelatedEntries.length > 0 && (
                <div className="sm:col-span-2">
                  <label
                    htmlFor="related-work-select"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Follow-Up Reference to Earlier Entry (Optional)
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
          )}
        </div>
      )}

      {/* Step 4: Save Actions */}
      <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-slate-100 pt-4">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
        >
          Cancel
        </button>

        {!initialEntry && (
          <button
            type="button"
            disabled={submitDisabled}
            onClick={() => void performSubmit(true)}
            className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-2 text-sm font-semibold text-blue-800 transition-colors hover:bg-blue-100 disabled:opacity-50 whitespace-nowrap"
          >
            {busy ? 'Saving...' : 'Save & Add Another'}
          </button>
        )}

        <button
          type="submit"
          disabled={submitDisabled}
          className="rounded-lg bg-blue-700 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap"
        >
          {busy
            ? 'Saving...'
            : isPreviewMode
            ? 'Test & Preview Save'
            : initialEntry
            ? 'Save Changes'
            : 'Save Work'}
        </button>
      </div>
    </form>
  );
};
