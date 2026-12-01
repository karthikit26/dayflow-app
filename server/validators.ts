import { z } from 'zod';
import {
  getDateTimePartsInTimezone as sharedGetDateTimePartsInTimezone,
  normalizeSprintStatusValue,
} from '../shared/workCalendar';
import {
  HOLIDAY_TYPES,
  LEAVE_TYPES,
  SPRINT_STATUSES,
  type FieldValue,
  type SemanticWorkStatus,
  type StoreData,
  type WorkFieldDefinition,
  type WorkFieldOption,
} from '../src/types';

export const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

const PERSONAL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'hotmail.com',
  'outlook.com',
  'icloud.com',
  'aol.com',
  'protonmail.com',
  'proton.me',
]);

export function isPersonalEmailDomain(email: string): boolean {
  const domain = email.split('@')[1]?.toLowerCase() || '';
  return PERSONAL_DOMAINS.has(domain);
}

export function getDateTimePartsInTimezone(
  date: Date,
  timezone: string
): { dateStr: string; timeStr: string; weekday: number } {
  const parts = sharedGetDateTimePartsInTimezone(date, timezone);
  return {
    dateStr: parts.dateStr,
    timeStr: parts.timeStr,
    weekday: parts.weekday,
  };
}

export function isValidUrl(val: string): boolean {
  try {
    const parsed = new URL(val);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function validateAdoReference(val: string): boolean {
  if (!val.trim()) return true;
  if (val.startsWith('http://') || val.startsWith('https://')) {
    return isValidUrl(val);
  }
  return /^[A-Za-z0-9#_.-]{2,64}$/.test(val.trim());
}

export function validateDynamicFieldValues(
  draft: StoreData,
  fields: WorkFieldDefinition[],
  options: WorkFieldOption[],
  rawValues: Record<string, unknown>,
  projectId?: string
): {
  cleaned: Record<string, FieldValue>;
  summary: string;
  category: string;
  status: string;
  semanticStatus: SemanticWorkStatus;
  sprintId?: string;
  adoReference?: string;
} {
  const cleaned: Record<string, FieldValue> = {};
  const activeFields = fields.filter((f) => f.active && !f.archived);

  let summary = '';
  let category = '';
  let status = '';
  let semanticStatus: SemanticWorkStatus = 'in_progress';
  let sprintId: string | undefined;
  let adoReference: string | undefined;

  for (const field of activeFields) {
    const raw = rawValues[field.fieldId];

    // Special handling for sprint dropdown populated from Sprints table (scoped to projectId)
    if (field.systemRole === 'sprint') {
      const strVal = typeof raw === 'string' ? raw.trim() : '';
      if (field.required && !strVal) {
        throw new Error(`${field.label} is required.`);
      }
      if (strVal) {
        const sprint = draft.sprints.find((s) => s.sprintId === strVal);
        if (!sprint) {
          throw new Error(`Referenced sprint "${strVal}" does not exist.`);
        }
        if (projectId && sprint.projectId !== projectId) {
          throw new Error(
            `Sprint "${sprint.name}" does not belong to the selected project.`
          );
        }
        cleaned[field.fieldId] = strVal;
        sprintId = strVal;
      }
      continue;
    }

    if (field.fieldType === 'checkbox') {
      const boolVal = Boolean(raw);
      if (field.required && !boolVal) {
        throw new Error(`${field.label} must be checked.`);
      }
      cleaned[field.fieldId] = boolVal;
      continue;
    }

    if (field.fieldType === 'multi_select') {
      const arr = Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
        : [];
      if (field.required && arr.length === 0) {
        throw new Error(`${field.label} requires at least one selection.`);
      }
      const allowed = new Set(
        options
          .filter((o) => o.fieldId === field.fieldId && o.active)
          .map((o) => o.value)
      );
      for (const item of arr) {
        if (!allowed.has(item)) {
          throw new Error(`Invalid option "${item}" for ${field.label}.`);
        }
      }
      if (arr.length > 0) cleaned[field.fieldId] = arr;
      continue;
    }

    if (field.fieldType === 'number') {
      const isEmpty = raw === undefined || raw === null || raw === '';
      if (isEmpty) {
        if (field.required) throw new Error(`${field.label} is required.`);
        continue;
      }
      const num = typeof raw === 'number' ? raw : Number(raw);
      if (Number.isNaN(num)) {
        throw new Error(`${field.label} must be a valid number.`);
      }
      if (field.validation?.min !== undefined && num < field.validation.min) {
        throw new Error(`${field.label} must be at least ${field.validation.min}.`);
      }
      if (field.validation?.max !== undefined && num > field.validation.max) {
        throw new Error(`${field.label} must be at most ${field.validation.max}.`);
      }
      cleaned[field.fieldId] = num;
      continue;
    }

    const strVal = typeof raw === 'string' ? raw.trim() : '';
    if (!strVal) {
      if (field.required) {
        throw new Error(`${field.label} is required.`);
      }
      continue;
    }

    if (field.fieldType === 'date' && !dateRegex.test(strVal)) {
      throw new Error(`${field.label} must be a valid YYYY-MM-DD date.`);
    }
    if (field.fieldType === 'url' && !isValidUrl(strVal)) {
      throw new Error(`${field.label} must be a valid http:// or https:// URL.`);
    }
    if (field.systemRole === 'ado_ref' && !validateAdoReference(strVal)) {
      throw new Error(
        `${field.label} must be a valid ticket ID (e.g. ADO-1234) or http(s) URL.`
      );
    }
    if (field.validation?.minLength && strVal.length < field.validation.minLength) {
      throw new Error(
        `${field.label} must be at least ${field.validation.minLength} characters.`
      );
    }
    if (field.validation?.maxLength && strVal.length > field.validation.maxLength) {
      throw new Error(
        `${field.label} must be at most ${field.validation.maxLength} characters.`
      );
    }
    if (field.validation?.pattern) {
      try {
        const re = new RegExp(field.validation.pattern);
        if (!re.test(strVal)) {
          throw new Error(`${field.label} does not match the required format.`);
        }
      } catch (e) {
        if (e instanceof Error && e.message.includes('required format')) throw e;
      }
    }

    if (field.fieldType === 'dropdown' || field.fieldType === 'radio') {
      const matchingOpt = options.find(
        (o) => o.fieldId === field.fieldId && o.active && o.value === strVal
      );
      if (!matchingOpt) {
        throw new Error(`Invalid option "${strVal}" selected for ${field.label}.`);
      }
      if (field.systemRole === 'status') {
        status = matchingOpt.label;
        semanticStatus = matchingOpt.semanticStatus || 'in_progress';
      } else if (field.systemRole === 'category') {
        category = matchingOpt.label;
      }
    }

    cleaned[field.fieldId] = strVal;

    if (field.systemRole === 'summary') summary = strVal;
    if (field.systemRole === 'ado_ref') adoReference = strVal;
  }

  if (!summary) {
    const firstText = Object.values(cleaned).find((v) => typeof v === 'string');
    summary = typeof firstText === 'string' ? firstText.slice(0, 180) : 'Work entry';
  }
  if (!category) category = 'General';
  if (!status) status = 'In Progress';

  return {
    cleaned,
    summary,
    category,
    status,
    semanticStatus,
    sprintId,
    adoReference,
  };
}

export const projectCreateSchema = z.object({
  name: z.string().trim().min(2, 'Project name must be at least 2 characters').max(120),
  description: z.string().trim().max(1000).optional().default(''),
  status: z.enum(['Active', 'Inactive', 'Archived']).default('Active'),
  useProjectConfig: z.boolean().default(false),
});

export const projectUpdateSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  description: z.string().trim().max(1000).optional(),
  status: z.enum(['Active', 'Inactive', 'Archived']).optional(),
  useProjectConfig: z.boolean().optional(),
});

export const projectInvitationCreateSchema = z.object({
  email: z.string().trim().email('Valid email address is required').transform((v) => v.toLowerCase()),
  projectRole: z.enum(['PROJECT_ADMIN', 'PROJECT_MEMBER']),
  expiresInDays: z.number().int().min(1).max(60).default(7),
});

export const projectMembershipPatchSchema = z.object({
  projectRole: z.enum(['PROJECT_ADMIN', 'PROJECT_MEMBER']).optional(),
  membershipStatus: z.enum(['Active', 'Inactive']).optional(),
});

export const workEntryPayloadSchema = z.object({
  projectId: z.string().trim().min(1, 'Project selection is required'),
  workDate: z.string().regex(dateRegex, 'Work date must be YYYY-MM-DD'),
  fieldValues: z.record(z.string(), z.unknown()),
  relatedWorkId: z.string().trim().optional(),
  targetUserId: z.string().trim().optional(),
  historicalCorrectionReason: z.string().trim().max(500).optional(),
  holidayExceptionReason: z.string().trim().max(500).optional(),
  idempotencyKey: z.string().trim().min(4).max(120).optional(),
});

export const workEntryPatchSchema = z.object({
  workDate: z.string().regex(dateRegex, 'Work date must be YYYY-MM-DD').optional(),
  fieldValues: z.record(z.string(), z.unknown()),
  relatedWorkId: z.string().trim().optional().nullable(),
  historicalCorrectionReason: z.string().trim().max(500).optional(),
  holidayExceptionReason: z.string().trim().max(500).optional(),
});

export const completeDaySchema = z.object({
  workDate: z.string().regex(dateRegex),
  noWorkReason: z.string().trim().max(1000).optional().default(''),
});

export const reopenDaySchema = z.object({
  userId: z.string().trim().min(1),
  workDate: z.string().regex(dateRegex),
  reason: z.string().trim().min(5, 'Reopen reason must be at least 5 characters').max(500),
});

const sprintStatusInputSchema = z
  .string()
  .transform((val) => normalizeSprintStatusValue(val))
  .refine((val) => (SPRINT_STATUSES as string[]).includes(val), {
    message: 'Invalid sprint status',
  });

export const sprintCreateSchema = z.object({
  projectId: z.string().trim().min(1, 'Project selection is required'),
  name: z.string().trim().min(2).max(120),
  objective: z.string().trim().max(1000).optional().default(''),
  startDate: z.string().regex(dateRegex),
  endDate: z.string().regex(dateRegex),
  status: sprintStatusInputSchema.default('Scheduled'),
  sprintNumber: z.number().int().min(1).max(9999).optional(),
  financialYear: z.string().trim().max(16).optional(),
  idempotencyKey: z.string().trim().min(4).max(120).optional(),
});

export const sprintCloneSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  objective: z.string().trim().max(1000).optional(),
  startDate: z.string().regex(dateRegex).optional(),
  endDate: z.string().regex(dateRegex).optional(),
  status: z.enum(['Scheduled', 'Active']).optional(),
  sprintNumber: z.number().int().min(1).max(9999).optional(),
  financialYear: z.string().trim().max(16).optional(),
  idempotencyKey: z.string().trim().min(4).max(120).optional(),
});

export const sprintUpdateSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  objective: z.string().trim().max(1000).optional(),
  startDate: z.string().regex(dateRegex).optional(),
  endDate: z.string().regex(dateRegex).optional(),
  status: sprintStatusInputSchema.optional(),
  sprintNumber: z.number().int().min(1).max(9999).optional(),
  financialYear: z.string().trim().max(16).optional(),
  reason: z.string().trim().max(500).optional(),
});

export const sprintPauseSchema = z.object({
  reason: z.string().trim().max(500).optional().default(''),
});

export const holidayCreateSchema = z.object({
  name: z.string().trim().min(2, 'Holiday name is required').max(160),
  startDate: z.string().regex(dateRegex, 'Start date must be YYYY-MM-DD'),
  endDate: z.string().regex(dateRegex, 'End date must be YYYY-MM-DD'),
  description: z.string().trim().max(1000).optional().default(''),
  holidayType: z
    .enum(HOLIDAY_TYPES as [string, ...string[]])
    .default('Public Holiday'),
  scope: z.enum(['Global', 'Project']).default('Global'),
  projectIds: z.array(z.string().trim().min(1)).optional().default([]),
  recurringAnnually: z.boolean().optional().default(false),
});

export const holidayUpdateSchema = holidayCreateSchema.partial();

export const holidayImportPreviewSchema = z.object({
  fileName: z.string().trim().min(1).max(255).optional().default('holiday-import'),
  fileType: z.enum(['csv', 'xlsx']),
  contentBase64: z.string().min(1, 'File content is required'),
});

export const holidayImportConfirmSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  fileType: z.enum(['csv', 'xlsx']),
  rows: z
    .array(
      z.object({
        name: z.string().trim().min(2).max(160),
        startDate: z.string().regex(dateRegex),
        endDate: z.string().regex(dateRegex),
        description: z.string().trim().max(1000).optional().default(''),
        holidayType: z.enum(HOLIDAY_TYPES as [string, ...string[]]),
        scope: z.enum(['Global', 'Project']),
        projectIds: z.array(z.string().trim()).default([]),
      })
    )
    .min(1, 'Select at least one valid row to import')
    .max(500),
});

export const leaveCreateSchema = z.object({
  userId: z.string().trim().min(1, 'Member selection is required'),
  startDate: z.string().regex(dateRegex, 'Start date must be YYYY-MM-DD'),
  endDate: z.string().regex(dateRegex, 'End date must be YYYY-MM-DD'),
  leaveType: z.enum(LEAVE_TYPES as [string, ...string[]]).default('Annual Leave'),
  durationType: z.enum(['Full Day', 'Half Day']).default('Full Day'),
  halfDayPeriod: z.enum(['Morning', 'Afternoon']).optional(),
  reason: z.string().trim().max(500).optional().default(''),
});

export const leaveUpdateSchema = z.object({
  startDate: z.string().regex(dateRegex).optional(),
  endDate: z.string().regex(dateRegex).optional(),
  leaveType: z.enum(LEAVE_TYPES as [string, ...string[]]).optional(),
  durationType: z.enum(['Full Day', 'Half Day']).optional(),
  halfDayPeriod: z.enum(['Morning', 'Afternoon']).optional().nullable(),
  reason: z.string().trim().max(500).optional(),
  status: z.enum(['Recorded', 'Cancelled']).optional(),
});

export const reportPreferenceSchema = z.object({
  columns: z
    .array(
      z.object({
        columnId: z.enum([
          'workDate',
          'project',
          'member',
          'summary',
          'details',
          'category',
          'status',
          'sprint',
          'adoReference',
          'createdBy',
          'createdAt',
          'updatedAt',
        ]),
        visible: z.boolean(),
        order: z.number().int().min(0).max(50),
        width: z.number().int().min(80).max(600).optional(),
      })
    )
    .min(1),
  defaultFilters: z
    .object({
      projectId: z.string().optional(),
      sprintId: z.string().optional(),
      userId: z.string().optional(),
      semanticStatus: z.enum(['completed', 'in_progress', 'blocked', '']).optional(),
      category: z.string().optional(),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
      search: z.string().optional(),
    })
    .optional(),
  sortBy: z.string().max(40).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  pageSize: z.number().int().min(10).max(100).optional(),
});

export const userCreateSchema = z.object({
  email: z.string().trim().email().transform((v) => v.toLowerCase()),
  name: z.string().trim().min(2).max(120),
  role: z.enum(['SUPER_ADMIN', 'ADMIN', 'MEMBER']).default('MEMBER'),
  status: z.enum(['Active', 'Inactive']).default('Active'),
  projectId: z.string().trim().optional(),
  projectRole: z.enum(['PROJECT_ADMIN', 'PROJECT_MEMBER']).optional(),
});

export const userUpdateSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  role: z.enum(['SUPER_ADMIN', 'ADMIN', 'MEMBER']).optional(),
  status: z.enum(['Active', 'Inactive']).optional(),
});

export const fieldCreateSchema = z.object({
  label: z.string().trim().min(2).max(100),
  fieldType: z.enum([
    'short_text',
    'long_text',
    'dropdown',
    'multi_select',
    'radio',
    'checkbox',
    'date',
    'url',
    'number',
  ]),
  required: z.boolean().default(false),
  placeholder: z.string().trim().max(200).optional().default(''),
  helpText: z.string().trim().max(300).optional().default(''),
  defaultValue: z.union([z.string(), z.array(z.string()), z.boolean(), z.number()]).optional(),
  validation: z
    .object({
      minLength: z.number().int().min(0).optional(),
      maxLength: z.number().int().min(1).optional(),
      min: z.number().optional(),
      max: z.number().optional(),
      pattern: z.string().optional(),
    })
    .optional(),
  options: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(80),
        semanticStatus: z.enum(['completed', 'in_progress', 'blocked']).optional(),
      })
    )
    .optional(),
});

export const fieldUpdateSchema = z.object({
  label: z.string().trim().min(2).max(100).optional(),
  required: z.boolean().optional(),
  placeholder: z.string().trim().max(200).optional(),
  helpText: z.string().trim().max(300).optional(),
  displayOrder: z.number().int().min(1).optional(),
  active: z.boolean().optional(),
  archived: z.boolean().optional(),
  defaultValue: z.union([z.string(), z.array(z.string()), z.boolean(), z.number()]).optional().nullable(),
  validation: z
    .object({
      minLength: z.number().int().min(0).optional(),
      maxLength: z.number().int().min(1).optional(),
      min: z.number().optional(),
      max: z.number().optional(),
      pattern: z.string().optional(),
    })
    .optional(),
});

export const fieldOptionCreateSchema = z.object({
  fieldId: z.string().trim().min(1),
  label: z.string().trim().min(1).max(80),
  semanticStatus: z.enum(['completed', 'in_progress', 'blocked']).optional(),
});

export const fieldOptionUpdateSchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  semanticStatus: z.enum(['completed', 'in_progress', 'blocked']).optional(),
  displayOrder: z.number().int().min(1).optional(),
  active: z.boolean().optional(),
});

export const sprintConfigUpdateSchema = z.object({
  prefix: z.string().trim().min(1).max(40).optional(),
  namingTemplate: z.string().trim().min(4).max(100).optional(),
  startingNumber: z.number().int().min(1).max(9999).optional(),
  fyStartMonth: z.number().int().min(1).max(12).optional(),
  fyStartDay: z.number().int().min(1).max(28).optional(),
  resetNumberingOnFyChange: z.boolean().optional(),
  autoGenerateEnabled: z.boolean().optional(),
});

export const settingsUpdateSchema = z.object({
  companyName: z.string().trim().min(2).max(120).optional(),
  timezone: z.string().trim().min(2).max(80).optional(),
  workingDays: z.array(z.number().int().min(0).max(6)).min(1).optional(),
  allowedDomains: z.array(z.string().trim().toLowerCase()).optional(),
  blockPersonalDomains: z.boolean().optional(),
  allowMemberEntryDeletion: z.boolean().optional(),
  minNoWorkReasonLength: z.number().int().min(3).max(200).optional(),
  memberMaxBackdateDays: z.number().int().min(0).max(365).optional(),
  allowAdminHistoricalCorrection: z.boolean().optional(),
  allowProjectAdminHolidays: z.boolean().optional(),
  sprintConfig: sprintConfigUpdateSchema.optional(),
  authMode: z.enum(['email_only', 'password_required']).optional(),
  requireAdminPassword: z.boolean().optional(),
});

export const initialWorkspaceSetupSchema = z.object({
  name: z.string().trim().min(2, 'Full name must be at least 2 characters').max(120),
  email: z.string().trim().email('Valid email address is required').transform((v) => v.toLowerCase()),
  password: z.string().min(6, 'Password must be at least 6 characters').max(128),
  companyName: z.string().trim().min(2).max(120).optional(),
});

export const emailLoginSchema = z.object({
  email: z.string().trim().email('Valid email address is required').transform((v) => v.toLowerCase()),
  password: z.string().max(128).optional(),
});

export const profilePasswordSchema = z.object({
  currentPassword: z.string().max(128).optional(),
  newPassword: z.string().min(6, 'Password must be at least 6 characters').max(128),
});
