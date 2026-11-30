import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Briefcase,
  Calendar,
  Compass,
  Plus,
  Search,
  X,
} from 'lucide-react';
import type { ProjectSummary } from '../types';

export interface CommandItem {
  id: string;
  group: 'Action' | 'Navigate' | 'Project';
  label: string;
  hint?: string;
  onSelect: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  projects: ProjectSummary[];
  activeProjectId: string;
  navItems: Array<{ id: string; label: string }>;
  onNavigate: (id: string) => void;
  onSelectProject: (projectId: string) => void;
  onQuickLogWork?: () => void;
  onJumpToday?: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onClose,
  projects,
  activeProjectId,
  navItems,
  onNavigate,
  onSelectProject,
  onQuickLogWork,
  onJumpToday,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const items = useMemo<CommandItem[]>(() => {
    const list: CommandItem[] = [];

    if (onQuickLogWork) {
      list.push({
        id: 'act-log-work',
        group: 'Action',
        label: 'Add Work Entry',
        hint: 'Open work logging form',
        onSelect: () => {
          onQuickLogWork();
          onClose();
        },
      });
    }

    if (onJumpToday) {
      list.push({
        id: 'act-today',
        group: 'Action',
        label: 'Jump to Today',
        hint: 'Reset selected work date',
        onSelect: () => {
          onJumpToday();
          onClose();
        },
      });
    }

    for (const nav of navItems) {
      list.push({
        id: `nav-${nav.id}`,
        group: 'Navigate',
        label: nav.label,
        hint: 'Workspace view',
        onSelect: () => {
          onNavigate(nav.id);
          onClose();
        },
      });
    }

    list.push({
      id: 'proj-all',
      group: 'Project',
      label: 'All Authorized Projects',
      hint: activeProjectId === '' ? 'Current scope' : 'Clear project focus',
      onSelect: () => {
        onSelectProject('');
        onClose();
      },
    });

    for (const p of projects) {
      list.push({
        id: `proj-${p.projectId}`,
        group: 'Project',
        label: p.name,
        hint: `${p.projectId} · ${p.status}`,
        onSelect: () => {
          onSelectProject(p.projectId);
          onClose();
        },
      });
    }

    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        (item.hint || '').toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q)
    );
  }, [
    query,
    navItems,
    projects,
    activeProjectId,
    onNavigate,
    onSelectProject,
    onQuickLogWork,
    onJumpToday,
    onClose,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (items.length === 0 ? 0 : (prev + 1) % items.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) =>
        items.length === 0 ? 0 : (prev - 1 + items.length) % items.length
      );
    } else if (e.key === 'Enter' && items[activeIndex]) {
      e.preventDefault();
      items[activeIndex].onSelect();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-slate-900/45 px-4 pt-20 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-2.5 border-b border-slate-200 px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-slate-400" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Jump to a screen, switch project, or log work..."
            className="w-full bg-transparent text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label="Close quick switcher"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-80 overflow-y-auto py-2">
          {items.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-slate-500">
              No matching views, projects, or actions.
            </div>
          ) : (
            items.map((item, idx) => {
              const selected = idx === activeIndex;
              const Icon =
                item.group === 'Action'
                  ? item.id === 'act-today'
                    ? Calendar
                    : Plus
                  : item.group === 'Project'
                  ? Briefcase
                  : Compass;

              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={item.onSelect}
                  className={`flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors ${
                    selected ? 'bg-blue-50 text-blue-950' : 'text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        selected ? 'text-blue-700' : 'text-slate-400'
                      }`}
                    />
                    <div className="truncate">
                      <p className="truncate text-sm font-medium">{item.label}</p>
                      {item.hint && (
                        <p className="truncate text-[11px] text-slate-500">
                          {item.hint}
                        </p>
                      )}
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] uppercase tracking-wider text-slate-400">
                    {item.group}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-slate-100 bg-slate-50 px-4 py-2 text-[11px] text-slate-500">
          <span>Use ↑↓ to move · Enter to select</span>
          <span className="font-mono">Esc to close</span>
        </div>
      </div>
    </div>
  );
};
