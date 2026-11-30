import type {
  HolidayScope,
  Project,
  ProjectMembership,
  ProjectRole,
  StoreData,
  UserRecord,
  WorkEntry,
} from '../src/types';

export interface ProjectPermissionContext {
  hasAccess: boolean;
  canManage: boolean;
  isOwner: boolean;
  effectiveProjectRole: ProjectRole | null;
  membership: ProjectMembership | null;
}

export function getActiveProjectMembership(
  store: StoreData,
  userId: string,
  projectId: string
): ProjectMembership | null {
  return (
    store.projectMemberships.find(
      (m) =>
        m.projectId === projectId &&
        m.userId === userId &&
        m.membershipStatus === 'Active'
    ) || null
  );
}

export function getProjectPermissionContext(
  store: StoreData,
  user: UserRecord,
  project: Project
): ProjectPermissionContext {
  const membership = getActiveProjectMembership(
    store,
    user.userId,
    project.projectId
  );

  if (user.role === 'SUPER_ADMIN') {
    return {
      hasAccess: true,
      canManage: true,
      isOwner: true,
      effectiveProjectRole: 'PROJECT_ADMIN',
      membership,
    };
  }

  if (!membership) {
    return {
      hasAccess: false,
      canManage: false,
      isOwner: false,
      effectiveProjectRole: null,
      membership: null,
    };
  }

  // Global MEMBER can never hold PROJECT_ADMIN privileges (prevents escalation)
  if (user.role === 'MEMBER') {
    return {
      hasAccess: true,
      canManage: false,
      isOwner: false,
      effectiveProjectRole: 'PROJECT_MEMBER',
      membership,
    };
  }

  // Global ADMIN: PROJECT_ADMIN when assigned PROJECT_ADMIN; otherwise member-level access if assigned PROJECT_MEMBER
  const canManage = membership.projectRole === 'PROJECT_ADMIN';
  const isOwner = project.ownerUserId === user.userId;

  return {
    hasAccess: true,
    canManage,
    isOwner,
    effectiveProjectRole: membership.projectRole,
    membership,
  };
}

export function canCreateProject(user: UserRecord): boolean {
  return user.role === 'SUPER_ADMIN' || user.role === 'ADMIN';
}

export function canAccessProject(
  store: StoreData,
  user: UserRecord,
  projectId: string
): boolean {
  const project = store.projects.find((p) => p.projectId === projectId);
  if (!project) return false;
  return getProjectPermissionContext(store, user, project).hasAccess;
}

export function canManageProject(
  store: StoreData,
  user: UserRecord,
  projectId: string
): boolean {
  const project = store.projects.find((p) => p.projectId === projectId);
  if (!project) return false;
  return getProjectPermissionContext(store, user, project).canManage;
}

export function getAccessibleProjectIds(
  store: StoreData,
  user: UserRecord
): Set<string> {
  if (user.role === 'SUPER_ADMIN') {
    return new Set(store.projects.map((p) => p.projectId));
  }
  const allowed = new Set<string>();
  for (const project of store.projects) {
    if (getProjectPermissionContext(store, user, project).hasAccess) {
      allowed.add(project.projectId);
    }
  }
  return allowed;
}

export function getManageableProjectIds(
  store: StoreData,
  user: UserRecord
): Set<string> {
  if (user.role === 'SUPER_ADMIN') {
    return new Set(store.projects.map((p) => p.projectId));
  }
  if (user.role === 'MEMBER') {
    return new Set();
  }
  const allowed = new Set<string>();
  for (const project of store.projects) {
    if (getProjectPermissionContext(store, user, project).canManage) {
      allowed.add(project.projectId);
    }
  }
  return allowed;
}

export function getUserProjectIds(store: StoreData, userId: string): string[] {
  return store.projectMemberships
    .filter((m) => m.userId === userId && m.membershipStatus === 'Active')
    .map((m) => m.projectId);
}

export function canAccessWorkEntry(
  store: StoreData,
  actor: UserRecord,
  entry: WorkEntry
): boolean {
  if (actor.role === 'SUPER_ADMIN') return true;
  if (!canAccessProject(store, actor, entry.projectId)) return false;
  if (entry.userId === actor.userId) return true;
  return canManageProject(store, actor, entry.projectId);
}

export function canModifyWorkEntry(
  store: StoreData,
  actor: UserRecord,
  entry: WorkEntry
): boolean {
  if (actor.role === 'SUPER_ADMIN') return true;
  if (!canAccessProject(store, actor, entry.projectId)) return false;
  if (entry.userId === actor.userId) return true;
  return canManageProject(store, actor, entry.projectId);
}

export function canLogWorkForUser(
  store: StoreData,
  actor: UserRecord,
  targetUserId: string,
  projectId: string
): boolean {
  const target = store.users.find(
    (u) => u.userId === targetUserId && u.status === 'Active'
  );
  if (!target) return false;

  if (targetUserId === actor.userId) {
    return canAccessProject(store, actor, projectId);
  }

  // Members can NEVER attribute work to another user
  if (actor.role === 'MEMBER') return false;

  // Must manage the project (or be SUPER_ADMIN)
  if (!canManageProject(store, actor, projectId)) return false;

  // Target user must have access to that project
  return canAccessProject(store, target, projectId);
}

export function canManageHoliday(
  store: StoreData,
  actor: UserRecord,
  scope: HolidayScope,
  projectIds: string[]
): boolean {
  if (actor.role === 'SUPER_ADMIN') return true;
  if (actor.role !== 'ADMIN') return false;
  if (scope === 'Global') return false;
  if (store.systemSettings.allowProjectAdminHolidays === false) return false;
  if (projectIds.length === 0) return false;
  const manageable = getManageableProjectIds(store, actor);
  return projectIds.every((pid) => manageable.has(pid));
}

export function canManageLeaveForUser(
  store: StoreData,
  actor: UserRecord,
  targetUserId: string
): boolean {
  if (actor.role === 'SUPER_ADMIN') return true;
  if (actor.role !== 'ADMIN') return false;
  if (targetUserId === actor.userId) return true;

  const target = store.users.find((u) => u.userId === targetUserId);
  if (!target || target.role === 'SUPER_ADMIN') return false;

  const manageable = getManageableProjectIds(store, actor);
  if (manageable.size === 0) return false;

  return store.projectMemberships.some(
    (m) =>
      m.userId === targetUserId &&
      m.membershipStatus === 'Active' &&
      manageable.has(m.projectId)
  );
}

export function assertNoRoleEscalation(
  actor: UserRecord,
  targetGlobalRole: UserRecord['role'],
  requestedProjectRole: ProjectRole
): string | null {
  if (targetGlobalRole === 'MEMBER' && requestedProjectRole === 'PROJECT_ADMIN') {
    return 'Cannot assign Project Admin role to a Member account. Promote their global role to Admin first via a Super Admin.';
  }
  if (
    requestedProjectRole === 'PROJECT_ADMIN' &&
    actor.role !== 'SUPER_ADMIN' &&
    actor.role !== 'ADMIN'
  ) {
    return 'Unauthorized role assignment.';
  }
  return null;
}
