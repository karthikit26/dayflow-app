import React from 'react';
import {
  AlertCircle,
  ArrowRightCircle,
  CalendarOff,
  CheckCircle2,
  Circle,
  Clock,
  PauseCircle,
  Sun,
} from 'lucide-react';

interface StatusTextProps {
  status: string;
}

export const StatusText: React.FC<StatusTextProps> = ({ status }) => {
  switch (status) {
    case 'Completed':
    case 'Submitted':
    case 'Active':
    case 'Approved':
    case 'Sent':
    case 'Accepted':
    case 'Recorded':
    case 'Work Recorded':
    case 'valid':
    case 'Success':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 whitespace-nowrap">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{status === 'valid' ? 'Valid' : status}</span>
        </span>
      );
    case 'In Progress':
    case 'Pending':
    case 'Scheduled':
    case 'Planned':
    case 'Reopened':
    case 'Queued':
    case 'Partial':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 whitespace-nowrap">
          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{status === 'Planned' ? 'Scheduled' : status}</span>
        </span>
      );
    case 'Paused':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-orange-700 whitespace-nowrap">
          <PauseCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{status}</span>
        </span>
      );
    case 'Blocked':
    case 'Overdue':
    case 'Failed':
    case 'Inactive':
    case 'Cancelled':
    case 'Revoked':
    case 'invalid':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 whitespace-nowrap">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{status === 'invalid' ? 'Invalid' : status}</span>
        </span>
      );
    case 'duplicate':
    case 'overlap':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 whitespace-nowrap">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{status === 'duplicate' ? 'Duplicate' : 'Overlap'}</span>
        </span>
      );
    case 'Holiday':
    case 'Public Holiday':
    case 'Company Holiday':
    case 'Project Holiday':
    case 'Optional Holiday':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-700 whitespace-nowrap">
          <Sun className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{status}</span>
        </span>
      );
    case 'Leave':
    case 'On Leave':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-700 whitespace-nowrap">
          <CalendarOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{status}</span>
        </span>
      );
    case 'Carried Forward':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-700 whitespace-nowrap">
          <ArrowRightCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{status}</span>
        </span>
      );
    case 'Closed':
    case 'Deferred':
    case 'Archived':
    case 'Expired':
    case 'No Work Recorded':
    case 'Non-Working Day':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 whitespace-nowrap">
          <PauseCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{status}</span>
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 whitespace-nowrap">
          <Circle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{status}</span>
        </span>
      );
  }
};

export const PriorityText: React.FC<{ priority: string }> = ({ priority }) => {
  const color =
    priority === 'Critical'
      ? 'text-red-700 font-semibold'
      : priority === 'High'
      ? 'text-amber-700 font-semibold'
      : priority === 'Medium'
      ? 'text-slate-700 font-medium'
      : 'text-slate-500 font-normal';

  return <span className={`text-xs whitespace-nowrap ${color}`}>{priority}</span>;
};
