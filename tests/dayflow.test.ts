import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApiApp } from '../server';
import { sanitizeSheetCell } from '../server/googleWorkspace';
import { InMemoryStoreRepository } from '../server/store';

function extractCookieValue(setCookieHeaders: string[], name: string): string {
  for (const h of setCookieHeaders) {
    const first = h.split(';')[0] || '';
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq).trim() === name) {
      return `${name}=${first.slice(eq + 1).trim()}`;
    }
  }
  return '';
}

async function apiCall(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    cookie?: string;
    body?: unknown;
    includeCsrfHeader?: boolean;
    origin?: string;
  } = {}
): Promise<{ status: number; json: any; setCookies: string[] }> {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.includeCsrfHeader !== false) {
    headers['X-Requested-With'] = 'DayFlow';
  }
  if (options.origin) headers.origin = options.origin;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  const setCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [];
  return { status: res.status, json, setCookies };
}

describe('DayFlow API, Persistent Email Auth, RBAC & Integrity', () => {
  let server: http.Server;
  let baseUrl = '';
  let superCookie = '';
  let memberCookie = '';
  let adminCookie = '';
  let projectAId = '';
  let projectBId = '';

  before(async () => {
    const repo = new InMemoryStoreRepository();
    const app = createApiApp(repo);
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind test server');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('requires initial setup once and issues persistent HttpOnly session cookie', async () => {
    const statusRes = await apiCall(baseUrl, '/api/auth/status');
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.needsSetup, true);

    const setupRes = await apiCall(baseUrl, '/api/auth/setup', {
      method: 'POST',
      body: {
        companyName: 'HoffenSoft Test',
        name: 'Alice Super',
        email: 'alice@company.com',
        password: 'supersecretpassword',
      },
    });
    assert.equal(setupRes.status, 201);
    assert.equal(setupRes.json.user.role, 'SUPER_ADMIN');
    superCookie = extractCookieValue(setupRes.setCookies, 'dayflow_session');
    assert.ok(superCookie.startsWith('dayflow_session='));

    // Second setup attempt must fail
    const secondSetup = await apiCall(baseUrl, '/api/auth/setup', {
      method: 'POST',
      body: {
        companyName: 'Hijack',
        name: 'Bob',
        email: 'bob@company.com',
        password: 'password123',
      },
    });
    assert.equal(secondSetup.status, 409);

    // Cookie persists across bootstrap requests
    const boot = await apiCall(baseUrl, '/api/bootstrap', { cookie: superCookie });
    assert.equal(boot.status, 200);
    assert.equal(boot.json.currentUser.email, 'alice@company.com');
    assert.equal(boot.json.currentUser.hasPassword, true);
  });

  it('allows pre-added MEMBER to sign in via email-only and stay signed in until explicit logout', async () => {
    // Super Admin adds an Admin and a Member
    const addAdmin = await apiCall(baseUrl, '/api/team', {
      method: 'POST',
      cookie: superCookie,
      body: {
        email: 'admin@company.com',
        name: 'Lead Admin',
        role: 'ADMIN',
        status: 'Active',
      },
    });
    assert.equal(addAdmin.status, 201);

    const addMember = await apiCall(baseUrl, '/api/team', {
      method: 'POST',
      cookie: superCookie,
      body: {
        email: 'dev@company.com',
        name: 'Dev Member',
        role: 'MEMBER',
        status: 'Active',
      },
    });
    assert.equal(addMember.status, 201);

    // Unknown uninvited email must be rejected
    const stranger = await apiCall(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'stranger@gmail.com' },
    });
    assert.equal(stranger.status, 403);

    // Pre-added MEMBER logs in cleanly with email only
    const loginMember = await apiCall(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'dev@company.com' },
    });
    assert.equal(loginMember.status, 200);
    assert.equal(loginMember.json.status, 'authenticated');
    memberCookie = extractCookieValue(loginMember.setCookies, 'dayflow_session');
    assert.ok(memberCookie);

    // ADMIN prompts to set password on first login because requireAdminPassword=true by default
    const adminPrompt = await apiCall(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'admin@company.com' },
    });
    assert.equal(adminPrompt.status, 200);
    assert.equal(adminPrompt.json.status, 'set_password_required');

    const adminLogin = await apiCall(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'admin@company.com', password: 'adminpassword1' },
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.json.status, 'authenticated');
    adminCookie = extractCookieValue(adminLogin.setCookies, 'dayflow_session');
    assert.ok(adminCookie);
  });

  it('rejects cookie-authenticated mutations missing Origin/CSRF header or from cross-origin', async () => {
    const missingCsrf = await apiCall(baseUrl, '/api/projects', {
      method: 'POST',
      cookie: superCookie,
      includeCsrfHeader: false,
      body: { name: 'Blocked Project', description: '', status: 'Active' },
    });
    assert.equal(missingCsrf.status, 403);

    const foreignOrigin = await apiCall(baseUrl, '/api/projects', {
      method: 'POST',
      cookie: superCookie,
      origin: 'https://evil.example',
      body: { name: 'Blocked Project 2', description: '', status: 'Active' },
    });
    assert.equal(foreignOrigin.status, 403);
  });

  it('enforces 3-tier RBAC and project isolation across MEMBER, ADMIN, SUPER_ADMIN', async () => {
    // Super Admin creates Project A and Project B
    const pA = await apiCall(baseUrl, '/api/projects', {
      method: 'POST',
      cookie: superCookie,
      body: {
        name: 'Project Alpha',
        description: 'Core delivery',
        status: 'Active',
        useProjectConfig: true,
      },
    });
    assert.equal(pA.status, 201);
    projectAId = pA.json.projectId;

    const pB = await apiCall(baseUrl, '/api/projects', {
      method: 'POST',
      cookie: superCookie,
      body: {
        name: 'Project Secret',
        description: 'Isolated',
        status: 'Active',
        useProjectConfig: false,
      },
    });
    assert.equal(pB.status, 201);
    projectBId = pB.json.projectId;

    // Member cannot create projects or read Audit Logs or edit System Settings
    const memberCreateProj = await apiCall(baseUrl, '/api/projects', {
      method: 'POST',
      cookie: memberCookie,
      body: { name: 'Unauthorized', description: '', status: 'Active' },
    });
    assert.equal(memberCreateProj.status, 403);

    const adminSettings = await apiCall(baseUrl, '/api/settings', {
      method: 'PATCH',
      cookie: adminCookie,
      body: { companyName: 'Hacked' },
    });
    assert.equal(adminSettings.status, 403);

    // Assign dev@company.com ONLY to Project Alpha via invitation accept
    const invRes = await apiCall(
      baseUrl,
      `/api/projects/${projectAId}/invitations`,
      {
        method: 'POST',
        cookie: superCookie,
        body: {
          email: 'dev@company.com',
          projectRole: 'PROJECT_MEMBER',
          expiresInDays: 7,
        },
      }
    );
    assert.equal(invRes.status, 201);

    const acceptRes = await apiCall(
      baseUrl,
      `/api/invitations/${invRes.json.invitationId}/accept`,
      {
        method: 'POST',
        cookie: memberCookie,
      }
    );
    assert.equal(acceptRes.status, 200);

    // Member logs work on Project Alpha (custom configScope='project')
    const bootMember = await apiCall(baseUrl, '/api/bootstrap', {
      cookie: memberCookie,
    });
    const today = bootMember.json.todayInTz;

    // Verify Member cannot see Project Secret
    assert.equal(
      bootMember.json.projects.some((p: any) => p.projectId === projectBId),
      false
    );

    const entry1 = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: memberCookie,
      body: {
        projectId: projectAId,
        workDate: today,
        fieldValues: {
          fld_summary: 'Implemented session persistence store',
          fld_category: 'Development',
          fld_status: 'Completed',
        },
      },
    });
    assert.equal(entry1.status, 201);
    assert.equal(entry1.json.configScope, 'project');

    const entry2 = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: memberCookie,
      body: {
        projectId: projectAId,
        workDate: today,
        fieldValues: {
          fld_summary: 'Added automated integration suite',
          fld_category: 'Testing / QA',
          fld_status: 'In Progress',
        },
      },
    });
    assert.equal(entry2.status, 201);

    // Delete first entry and create a third -> verify monotonic ID never collides
    const delRes = await apiCall(
      baseUrl,
      `/api/work-entries/${entry1.json.workId}`,
      {
        method: 'DELETE',
        cookie: memberCookie,
      }
    );
    assert.equal(delRes.status, 200);

    const entry3 = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: memberCookie,
      body: {
        projectId: projectAId,
        workDate: today,
        fieldValues: {
          fld_summary: 'Verified ID uniqueness after deletion',
          fld_category: 'Development',
          fld_status: 'Completed',
        },
      },
    });
    assert.equal(entry3.status, 201);
    assert.notEqual(entry3.json.workId, entry2.json.workId);
    assert.notEqual(entry3.json.workId, entry1.json.workId);

    // Revert Project Alpha to Global Defaults -> existing entry keeps configScope='project'
    const modeOff = await apiCall(
      baseUrl,
      `/api/projects/${projectAId}/config/mode`,
      {
        method: 'POST',
        cookie: superCookie,
        body: { useProjectConfig: false },
      }
    );
    assert.equal(modeOff.status, 200);

    const paginated = await apiCall(
      baseUrl,
      `/api/work-entries?projectId=${projectAId}&limit=10`,
      { cookie: memberCookie }
    );
    assert.equal(paginated.status, 200);
    assert.equal(paginated.json.total, 2);
    assert.equal(paginated.json.items[0].configScope, 'project');
  });

  it('revokes session immediately on logout and on account deactivation', async () => {
    const logoutRes = await apiCall(baseUrl, '/api/auth/logout', {
      method: 'POST',
      cookie: memberCookie,
    });
    assert.equal(logoutRes.status, 200);

    const afterLogout = await apiCall(baseUrl, '/api/bootstrap', {
      cookie: memberCookie,
    });
    assert.equal(afterLogout.status, 401);

    // Re-login as member, then Super Admin deactivates member -> session must immediately fail
    const reLogin = await apiCall(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'dev@company.com' },
    });
    assert.equal(reLogin.status, 200);
    const freshMemberCookie = extractCookieValue(reLogin.setCookies, 'dayflow_session');

    const boot = await apiCall(baseUrl, '/api/bootstrap', { cookie: superCookie });
    const devUser = boot.json.users.find((u: any) => u.email === 'dev@company.com');
    assert.ok(devUser);

    const deactivate = await apiCall(baseUrl, `/api/team/${devUser.userId}`, {
      method: 'PATCH',
      cookie: superCookie,
      body: { status: 'Inactive' },
    });
    assert.equal(deactivate.status, 200);

    const afterDeactivate = await apiCall(baseUrl, '/api/bootstrap', {
      cookie: freshMemberCookie,
    });
    assert.equal(afterDeactivate.status, 401);
  });

  it('neutralizes spreadsheet/CSV formula injection prefixes', () => {
    assert.equal(sanitizeSheetCell('=CMD("calc")'), `'=CMD("calc")`);
    assert.equal(sanitizeSheetCell('+1+1'), `'+1+1`);
    assert.equal(sanitizeSheetCell('-2+3'), `'-2+3`);
    assert.equal(sanitizeSheetCell('@SUM(A1:A2)'), `'@SUM(A1:A2)`);
    assert.equal(sanitizeSheetCell('\t=1'), `'\t=1`);
    assert.equal(sanitizeSheetCell('Normal summary'), 'Normal summary');
    assert.equal(sanitizeSheetCell(42), 42);
  });
});
