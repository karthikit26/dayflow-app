import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApiApp } from '../server';
import { WORKSHEET_NAMES, buildSheetRows, sanitizeSheetCell } from '../server/googleWorkspace';
import { reconcileProjectSprints } from '../server/sprintEngine';
import {
  InMemoryStoreRepository,
  createInitialStore,
  performHistoricalSprintMigration,
} from '../server/store';
import {
  classifyUserDayState,
  getDefaultSummarySprints,
  getFinancialYearInfo,
  getNextWorkingWeek,
  getPreviousWorkingWeek,
  getSprintEndBoundaryUtcIso,
  getWorkingWeekBounds,
  localDateTimeToUtcIso,
  shiftIsoDate,
} from '../shared/workCalendar';
import type { Sprint, StoreData, UserRecord, WorkEntry } from '../src/types';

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
): Promise<{ status: number; json: any; text: string; setCookies: string[]; headers: Headers }> {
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
  return { status: res.status, json, text, setCookies, headers: res.headers };
}

/**
 * Minimal pure-Node OOXML .xlsx generator (stored uncompressed ZIP with valid CRC32)
 * so end-to-end binary XLSX parsing via `read-excel-file/node` is verified in tests.
 */
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildMinimalXlsxBuffer(rows: string[][]): Buffer {
  const xmlEsc = (s: string) =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const colRef = (idx: number): string => {
    let n = idx + 1;
    let out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };

  const sheetRowsXml = rows
    .map((cells, rIdx) => {
      const rowNum = rIdx + 1;
      const cellsXml = cells
        .map(
          (val, cIdx) =>
            `<c r="${colRef(cIdx)}${rowNum}" t="inlineStr"><is><t>${xmlEsc(val)}</t></is></c>`
        )
        .join('');
      return `<row r="${rowNum}">${cellsXml}</row>`;
    })
    .join('');

  const files: Array<{ name: string; content: Buffer }> = [
    {
      name: '[Content_Types].xml',
      content: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
          '</Types>',
        'utf8'
      ),
    },
    {
      name: '_rels/.rels',
      content: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          '</Relationships>',
        'utf8'
      ),
    },
    {
      name: 'xl/workbook.xml',
      content: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          '<sheets><sheet name="Holidays" sheetId="1" r:id="rId1"/></sheets>' +
          '</workbook>',
        'utf8'
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          '</Relationships>',
        'utf8'
      ),
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
          `<sheetData>${sheetRowsXml}</sheetData>` +
          '</worksheet>',
        'utf8'
      ),
    },
  ];

  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const crc = crc32(file.content);
    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(file.content.length, 18);
    localHeader.writeUInt32LE(file.content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    const cdHeader = Buffer.alloc(46 + nameBuf.length);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(0, 10);
    cdHeader.writeUInt16LE(0, 12);
    cdHeader.writeUInt16LE(0, 14);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(file.content.length, 20);
    cdHeader.writeUInt32LE(file.content.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(0, 38);
    cdHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(cdHeader, 46);

    localParts.push(localHeader, file.content);
    cdParts.push(cdHeader);
    offset += localHeader.length + file.content.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe('DayFlow Baseline API, Persistent Email Auth, RBAC & Integrity', () => {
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

    const boot = await apiCall(baseUrl, '/api/bootstrap', { cookie: superCookie });
    assert.equal(boot.status, 200);
    assert.equal(boot.json.currentUser.email, 'alice@company.com');
    assert.equal(boot.json.currentUser.hasPassword, true);
  });

  it('allows pre-added MEMBER to sign in via email-only and stay signed in until explicit logout', async () => {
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

    const stranger = await apiCall(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'stranger@gmail.com' },
    });
    assert.equal(stranger.status, 403);

    const loginMember = await apiCall(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'dev@company.com' },
    });
    assert.equal(loginMember.status, 200);
    assert.equal(loginMember.json.status, 'authenticated');
    memberCookie = extractCookieValue(loginMember.setCookies, 'dayflow_session');
    assert.ok(memberCookie);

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

    const bootMember = await apiCall(baseUrl, '/api/bootstrap', {
      cookie: memberCookie,
    });
    const today = bootMember.json.todayInTz;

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

describe('Shared Work Calendar Engine & Automated Sprint Engine', () => {
  it('enforces consistent Monday–Friday working week bounds and next/previous helpers', () => {
    // 2026-11-30 is Monday, 2026-12-04 is Friday, 2026-12-05 is Saturday, 2026-12-06 is Sunday
    assert.deepEqual(getWorkingWeekBounds('2026-11-30'), {
      startDate: '2026-11-30',
      endDate: '2026-12-04',
    });
    assert.deepEqual(getWorkingWeekBounds('2026-12-02'), {
      startDate: '2026-11-30',
      endDate: '2026-12-04',
    });
    assert.deepEqual(getWorkingWeekBounds('2026-12-05'), {
      startDate: '2026-11-30',
      endDate: '2026-12-04',
    });
    assert.deepEqual(getWorkingWeekBounds('2026-12-06'), {
      startDate: '2026-11-30',
      endDate: '2026-12-04',
    });
    assert.deepEqual(getNextWorkingWeek('2026-12-04'), {
      startDate: '2026-12-07',
      endDate: '2026-12-11',
    });
    assert.deepEqual(getPreviousWorkingWeek('2026-11-30'), {
      startDate: '2026-11-23',
      endDate: '2026-11-27',
    });
  });

  it('handles DST-aware timezone sprint closing boundaries accurately', () => {
    // America/New_York EDT (summer, UTC-4): Friday 2026-07-10 23:59:59.999 -> Saturday 03:59:59.999Z
    const summerClose = getSprintEndBoundaryUtcIso('2026-07-10', 'America/New_York');
    assert.equal(summerClose, '2026-07-11T03:59:59.999Z');

    // America/New_York EST (winter, UTC-5): Friday 2026-12-04 23:59:59.999 -> Saturday 04:59:59.999Z
    const winterClose = getSprintEndBoundaryUtcIso('2026-12-04', 'America/New_York');
    assert.equal(winterClose, '2026-12-05T04:59:59.999Z');

    // Asia/Kolkata (UTC+05:30): Friday 2026-12-04 23:59:59.999 -> 2026-12-04T18:29:59.999Z
    const istStart = localDateTimeToUtcIso('2026-11-30', 0, 0, 0, 0, 'Asia/Kolkata');
    const istEnd = getSprintEndBoundaryUtcIso('2026-12-04', 'Asia/Kolkata');
    assert.equal(istStart, '2026-11-29T18:30:00.000Z');
    assert.equal(istEnd, '2026-12-04T18:29:59.999Z');
  });

  it('computes configurable Financial Year transitions (April 1 default & Jan 1 option)', () => {
    const beforeFyReset = getFinancialYearInfo('2026-03-31', 4, 1);
    assert.equal(beforeFyReset.financialYearLabel, 'FY 26');
    assert.equal(beforeFyReset.financialYearShort, '26');

    const onFyReset = getFinancialYearInfo('2026-04-01', 4, 1);
    assert.equal(onFyReset.financialYearLabel, 'FY 27');
    assert.equal(onFyReset.financialYearShort, '27');

    const janFy = getFinancialYearInfo('2026-11-30', 1, 1);
    assert.equal(janFy.financialYearLabel, 'FY 26');
  });

  it('distinguishes calendar availability states without inferring absence from missing work logs', () => {
    const holidays = [
      {
        holidayId: 'HOL-0001',
        name: 'Foundation Day',
        startDate: '2026-12-02',
        endDate: '2026-12-02',
        description: '',
        holidayType: 'Company Holiday' as const,
        scope: 'Global' as const,
        projectIds: [],
        createdBy: 'super@co.com',
        createdByUserId: 'USR-001',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ];
    const leaves = [
      {
        leaveId: 'LVE-0001',
        userId: 'USR-002',
        startDate: '2026-12-03',
        endDate: '2026-12-03',
        leaveType: 'Sick Leave' as const,
        durationType: 'Half Day' as const,
        halfDayPeriod: 'Morning' as const,
        status: 'Recorded' as const,
        createdBy: 'admin@co.com',
        createdByUserId: 'USR-001',
        createdByRole: 'ADMIN' as const,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ];

    assert.equal(
      classifyUserDayState({ userId: 'USR-002', date: '2026-11-30', workEntryCount: 2, holidays, leaves }).classification,
      'work_recorded'
    );
    assert.equal(
      classifyUserDayState({ userId: 'USR-002', date: '2026-12-01', workEntryCount: 0, holidays, leaves }).classification,
      'no_work_recorded'
    );
    assert.equal(
      classifyUserDayState({ userId: 'USR-002', date: '2026-12-02', workEntryCount: 0, holidays, leaves }).classification,
      'holiday'
    );
    assert.equal(
      classifyUserDayState({ userId: 'USR-002', date: '2026-12-03', workEntryCount: 0, holidays, leaves }).classification,
      'leave'
    );
    assert.equal(
      classifyUserDayState({ userId: 'USR-002', date: '2026-12-05', workEntryCount: 0, holidays, leaves }).classification,
      'non_working_day'
    );
  });

  it('runs idempotent sprint reconciliation, downtime recovery at Friday 23:59, FY numbering & safe migration', () => {
    const store = createInitialStore();
    store.projects.push(
      {
        projectId: 'PRJ-001',
        name: 'Core Platform',
        description: '',
        ownerUserId: 'USR-001',
        createdBy: 'a@co.com',
        status: 'Active',
        useProjectConfig: false,
        activeConfigVersion: 1,
        createdAt: '2026-03-01T00:00:00Z',
        updatedAt: '2026-03-01T00:00:00Z',
      },
      {
        projectId: 'PRJ-002',
        name: 'Mobile App',
        description: '',
        ownerUserId: 'USR-001',
        createdBy: 'a@co.com',
        status: 'Active',
        useProjectConfig: false,
        activeConfigVersion: 1,
        createdAt: '2026-03-01T00:00:00Z',
        updatedAt: '2026-03-01T00:00:00Z',
      }
    );

    // Pre-existing manual historical sprint that must retain its ID and associations
    store.sprints.push({
      sprintId: 'SPR-HIST-001',
      projectId: 'PRJ-001',
      name: 'Legacy Sprint Zero',
      objective: 'Manual milestone',
      startDate: '2026-03-23',
      endDate: '2026-03-27',
      status: 'Active',
      isAutoGenerated: false,
      createdBy: 'a@co.com',
      createdAt: '2026-03-23T00:00:00Z',
      updatedAt: '2026-03-23T00:00:00Z',
    });
    store.workEntries.push({
      workId: 'WRK-0001',
      projectId: 'PRJ-001',
      userId: 'USR-002',
      workDate: '2026-03-25',
      configVersion: 1,
      fieldValues: {},
      summary: 'Completed legacy task',
      category: 'Development',
      status: 'Completed',
      semanticStatus: 'completed',
      createdBy: 'm@co.com',
      createdByUserId: 'USR-002',
      createdByRole: 'MEMBER',
      createdAt: '2026-03-25T10:00:00Z',
      updatedAt: '2026-03-25T10:00:00Z',
    });

    const migReport = performHistoricalSprintMigration(store, 'super@co.com');
    assert.equal(migReport.preservedManualSprints, 1);
    assert.equal(migReport.unambiguousAutoLinkedCount, 1);
    assert.equal(store.workEntries[0].sprintId, 'SPR-HIST-001');

    // Run scheduler on Monday 2026-03-30 (FY 26 end week) -> should recover/close SPR-HIST-001 at 2026-03-27 Friday boundary and create current + next week sprints
    const run1 = reconcileProjectSprints(store, {
      trigger: 'startup',
      now: new Date('2026-03-30T09:00:00Z'),
    });
    assert.ok(run1.closedSprintIds.includes('SPR-HIST-001'));
    assert.equal(run1.recoveredCount, 1);
    assert.equal(run1.createdSprintIds.length, 4); // 2 projects * (current Active + next Scheduled)

    const closedLegacy = store.sprints.find((s) => s.sprintId === 'SPR-HIST-001')!;
    assert.equal(closedLegacy.status, 'Closed');
    assert.equal(closedLegacy.endDate, '2026-03-27'); // Never extended!
    assert.equal(closedLegacy.closedAt, getSprintEndBoundaryUtcIso('2026-03-27', 'Asia/Kolkata'));

    // FY reset check: week starting 2026-03-30 is FY 26 Sprint 1; week starting 2026-04-06 is FY 27 Sprint 1
    const prj1Fy26 = store.sprints.find((s) => s.projectId === 'PRJ-001' && s.startDate === '2026-03-30')!;
    const prj1Fy27 = store.sprints.find((s) => s.projectId === 'PRJ-001' && s.startDate === '2026-04-06')!;
    assert.equal(prj1Fy26.financialYear, '26');
    assert.equal(prj1Fy27.financialYear, '27');
    assert.equal(prj1Fy27.sprintNumber, 1);
    assert.equal(prj1Fy27.name, 'Sprint 1 (FY 27)');

    // Second run with identical timestamp must be completely idempotent
    const countBefore = store.sprints.length;
    const run2 = reconcileProjectSprints(store, {
      trigger: 'cron',
      now: new Date('2026-03-30T10:00:00Z'),
    });
    assert.equal(run2.createdSprintIds.length, 0);
    assert.equal(store.sprints.length, countBefore);
  });

  it('selects Active sprint on weekdays and most recently Closed sprint on weekends for Weekly Team Update defaults', () => {
    const sprints: Sprint[] = [
      {
        sprintId: 'SPR-OLD',
        projectId: 'PRJ-1',
        name: 'Sprint 16 (FY 27)',
        objective: 'Last week',
        startDate: '2026-11-23',
        endDate: '2026-11-27',
        status: 'Closed',
        createdBy: 'SYSTEM',
        createdAt: '2026-11-20T00:00:00Z',
        updatedAt: '2026-11-27T18:30:00Z',
      },
      {
        sprintId: 'SPR-CUR',
        projectId: 'PRJ-1',
        name: 'Sprint 17 (FY 27)',
        objective: 'This week',
        startDate: '2026-11-30',
        endDate: '2026-12-04',
        status: 'Active',
        createdBy: 'SYSTEM',
        createdAt: '2026-11-27T00:00:00Z',
        updatedAt: '2026-11-30T00:00:00Z',
      },
    ];

    const wedSelection = getDefaultSummarySprints(sprints, '2026-12-02');
    assert.equal(wedSelection.mode, 'weekday_current');
    assert.equal(wedSelection.selectedSprints[0].sprintId, 'SPR-CUR');

    const satSelection = getDefaultSummarySprints(
      sprints.map((s) => (s.sprintId === 'SPR-CUR' ? { ...s, status: 'Closed' as const } : s)),
      '2026-12-05'
    );
    assert.equal(satSelection.isWeekend, true);
    assert.equal(satSelection.mode, 'weekend_most_recent_closed');
    assert.equal(satSelection.selectedSprints[0].sprintId, 'SPR-CUR');
  });
});

describe('Holidays (CSV/XLSX), Leaves, Flexible Logging, Attribution, Reports & Weekly Update End-to-End', () => {
  let server: http.Server;
  let baseUrl = '';
  let superCookie = '';
  let adminCookie = '';
  let dev1Cookie = '';
  let dev2Cookie = '';
  let superUserId = '';
  let adminUserId = '';
  let dev1UserId = '';
  let dev2UserId = '';
  let prjAlphaId = '';
  let prjBetaId = '';
  let activeSprintAlphaId = '';
  let closedSprintAlphaId = '';
  let todayStr = '';

  before(async () => {
    const repo = new InMemoryStoreRepository();
    const app = createApiApp(repo);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // Setup Super Admin
    const setupRes = await apiCall(baseUrl, '/api/auth/setup', {
      method: 'POST',
      body: {
        companyName: 'DayFlow Enterprise',
        name: 'Sarah Super',
        email: 'sarah@acme.com',
        password: 'superpassword1',
      },
    });
    assert.equal(setupRes.status, 201);
    superCookie = extractCookieValue(setupRes.setCookies, 'dayflow_session');
    superUserId = setupRes.json.user.userId;

    // Create Admin, Dev1, Dev2
    const uAdmin = await apiCall(baseUrl, '/api/team', {
      method: 'POST',
      cookie: superCookie,
      body: { email: 'alex.admin@acme.com', name: 'Alex Admin', role: 'ADMIN' },
    });
    adminUserId = uAdmin.json.userId;
    await apiCall(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'alex.admin@acme.com', password: 'adminpassword1' },
    }).then((r) => {
      adminCookie = extractCookieValue(r.setCookies, 'dayflow_session');
    });

    const uDev1 = await apiCall(baseUrl, '/api/team', {
      method: 'POST',
      cookie: superCookie,
      body: { email: 'priya@acme.com', name: 'Priya Dev', role: 'MEMBER' },
    });
    dev1UserId = uDev1.json.userId;
    await apiCall(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'priya@acme.com' },
    }).then((r) => {
      dev1Cookie = extractCookieValue(r.setCookies, 'dayflow_session');
    });

    const uDev2 = await apiCall(baseUrl, '/api/team', {
      method: 'POST',
      cookie: superCookie,
      body: { email: 'rohan@acme.com', name: 'Rohan QA', role: 'MEMBER' },
    });
    dev2UserId = uDev2.json.userId;
    await apiCall(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: 'rohan@acme.com' },
    }).then((r) => {
      dev2Cookie = extractCookieValue(r.setCookies, 'dayflow_session');
    });

    // Projects Alpha (Administered by Alex + members Priya & Rohan) and Beta (Super Admin only)
    const pA = await apiCall(baseUrl, '/api/projects', {
      method: 'POST',
      cookie: superCookie,
      body: { name: 'Alpha Portal', description: 'Customer app', status: 'Active' },
    });
    prjAlphaId = pA.json.projectId;

    const pB = await apiCall(baseUrl, '/api/projects', {
      method: 'POST',
      cookie: superCookie,
      body: { name: 'Beta Security', description: 'Internal sec', status: 'Active' },
    });
    prjBetaId = pB.json.projectId;

    // Assign memberships via team/invitations
    for (const invite of [
      { email: 'alex.admin@acme.com', role: 'PROJECT_ADMIN', cookie: adminCookie },
      { email: 'priya@acme.com', role: 'PROJECT_MEMBER', cookie: dev1Cookie },
      { email: 'rohan@acme.com', role: 'PROJECT_MEMBER', cookie: dev2Cookie },
    ]) {
      const inv = await apiCall(baseUrl, `/api/projects/${prjAlphaId}/invitations`, {
        method: 'POST',
        cookie: superCookie,
        body: { email: invite.email, projectRole: invite.role, expiresInDays: 7 },
      });
      await apiCall(baseUrl, `/api/invitations/${inv.json.invitationId}/accept`, {
        method: 'POST',
        cookie: invite.cookie,
      });
    }

    const boot = await apiCall(baseUrl, '/api/bootstrap', { cookie: superCookie });
    todayStr = boot.json.todayInTz;

    // Ensure an Active sprint and a past Closed sprint on Alpha Portal
    const curWeek = getWorkingWeekBounds(todayStr);
    const prevWeek = getPreviousWorkingWeek(todayStr);

    let alphaActive = boot.json.sprints.find(
      (s: any) => s.projectId === prjAlphaId && s.status === 'Active'
    );
    if (!alphaActive) {
      const createdAct = await apiCall(baseUrl, '/api/sprints', {
        method: 'POST',
        cookie: adminCookie,
        body: {
          projectId: prjAlphaId,
          name: 'Sprint Current Alpha',
          objective: 'Current week delivery',
          startDate: curWeek.startDate,
          endDate: curWeek.endDate,
          status: 'Active',
        },
      });
      alphaActive = createdAct.json;
    }
    activeSprintAlphaId = alphaActive.sprintId;

    const createdClosed = await apiCall(baseUrl, '/api/sprints', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        projectId: prjAlphaId,
        name: 'Sprint Closed Alpha',
        objective: 'Last week delivery',
        startDate: prevWeek.startDate,
        endDate: prevWeek.endDate,
        status: 'Closed',
      },
    });
    assert.equal(createdClosed.status, 201);
    closedSprintAlphaId = createdClosed.json.sprintId;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  it('supports pause & resume sprint lifecycle preserving work entries and blocking paused logging', async () => {
    const pauseRes = await apiCall(baseUrl, `/api/sprints/${activeSprintAlphaId}/pause`, {
      method: 'POST',
      cookie: adminCookie,
      body: { reason: 'Release freeze check' },
    });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.json.status, 'Paused');
    assert.equal(pauseRes.json.pauseHistory.length, 1);

    // Work entry linked to a Paused sprint is rejected with 409
    const blockedLog = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: dev1Cookie,
      body: {
        projectId: prjAlphaId,
        workDate: todayStr,
        fieldValues: {
          fld_summary: 'Attempt during pause',
          fld_category: 'Development',
          fld_status: 'In Progress',
          fld_sprint: activeSprintAlphaId,
        },
      },
    });
    assert.equal(blockedLog.status, 409);

    const resumeRes = await apiCall(baseUrl, `/api/sprints/${activeSprintAlphaId}/resume`, {
      method: 'POST',
      cookie: adminCookie,
      body: { reason: 'Freeze cleared' },
    });
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.json.status, 'Active');
    assert.equal(resumeRes.json.pauseHistory.length, 2);
  });

  it('validates & imports Holidays via manual API, CSV preview/confirm & real binary XLSX', async () => {
    const tpl = await apiCall(baseUrl, '/api/holidays/template', { cookie: adminCookie });
    assert.equal(tpl.status, 200);
    assert.ok(tpl.text.includes('Holiday Name,Start Date,End Date'));

    // Admin blocked from creating Global holiday
    const forbiddenGlobal = await apiCall(baseUrl, '/api/holidays', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        name: 'Unauthorized Global Break',
        startDate: '2026-08-15',
        endDate: '2026-08-15',
        holidayType: 'Public Holiday',
        scope: 'Global',
        projectIds: [],
      },
    });
    assert.equal(forbiddenGlobal.status, 403);

    // Super Admin creates Global holiday
    const globalHol = await apiCall(baseUrl, '/api/holidays', {
      method: 'POST',
      cookie: superCookie,
      body: {
        name: 'Republic Break',
        startDate: '2026-01-26',
        endDate: '2026-01-26',
        holidayType: 'Public Holiday',
        scope: 'Global',
        projectIds: [],
      },
    });
    assert.equal(globalHol.status, 201);

    // CSV bulk preview with valid, duplicate & invalid rows
    const csvData = [
      'Holiday Name,Start Date,End Date,Description,Holiday Type,Scope,Applicable Project',
      'Spring Offsite,2026-05-01,2026-05-02,Two days,Company Holiday,Global,',
      'Republic Break,2026-01-26,2026-01-26,Dup global,Public Holiday,Global,',
      'Bad Date Holiday,not-a-date,2026-05-05,Invalid row,Public Holiday,Global,',
    ].join('\n');

    const csvPrev = await apiCall(baseUrl, '/api/holidays/import/preview', {
      method: 'POST',
      cookie: superCookie,
      body: {
        fileName: 'holidays.csv',
        fileType: 'csv',
        contentBase64: Buffer.from(csvData, 'utf8').toString('base64'),
      },
    });
    assert.equal(csvPrev.status, 200);
    assert.equal(csvPrev.json.summary.validCount, 1);
    assert.equal(csvPrev.json.summary.duplicateCount, 1);
    assert.equal(csvPrev.json.summary.invalidCount, 1);

    // Real binary XLSX upload parsed by read-excel-file/node
    const xlsxBuf = buildMinimalXlsxBuffer([
      ['Holiday Name', 'Start Date', 'End Date', 'Description', 'Holiday Type', 'Scope', 'Applicable Project'],
      ['Alpha Release Freeze', '2026-09-10', '2026-09-10', 'Project break', 'Project Holiday', 'Project', prjAlphaId],
    ]);
    const xlsxPrev = await apiCall(baseUrl, '/api/holidays/import/preview', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        fileName: 'alpha-holidays.xlsx',
        fileType: 'xlsx',
        contentBase64: xlsxBuf.toString('base64'),
      },
    });
    assert.equal(xlsxPrev.status, 200);
    assert.equal(xlsxPrev.json.summary.validCount, 1);
    assert.deepEqual(xlsxPrev.json.previews[0].resolvedProjectIds, [prjAlphaId]);

    const confirmRes = await apiCall(baseUrl, '/api/holidays/import/confirm', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        fileName: 'alpha-holidays.xlsx',
        fileType: 'xlsx',
        rows: xlsxPrev.json.previews
          .filter((r: any) => r.status === 'valid')
          .map((r: any) => ({
            name: r.name,
            startDate: r.startDate,
            endDate: r.endDate,
            description: r.description,
            holidayType: r.holidayType,
            scope: r.scope,
            projectIds: r.resolvedProjectIds,
          })),
      },
    });
    assert.equal(confirmRes.status, 201);
    assert.equal(confirmRes.json.importedCount, 1);

    const audits = await apiCall(baseUrl, '/api/audit-logs?action=HOLIDAY_BULK_IMPORTED', {
      cookie: superCookie,
    });
    assert.equal(audits.status, 200);
    assert.ok(audits.json.total >= 1);
  });

  it('manages Leaves with half-day rules, overlap rejection & peer privacy masking', async () => {
    const amLeave = await apiCall(baseUrl, '/api/leaves', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        userId: dev1UserId,
        startDate: '2026-10-12',
        endDate: '2026-10-12',
        leaveType: 'Sick Leave',
        durationType: 'Half Day',
        halfDayPeriod: 'Morning',
        reason: 'Doctor appointment',
      },
    });
    assert.equal(amLeave.status, 201);

    // Same Morning slot -> 409 conflict
    const conflictLeave = await apiCall(baseUrl, '/api/leaves', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        userId: dev1UserId,
        startDate: '2026-10-12',
        endDate: '2026-10-12',
        leaveType: 'Casual Leave',
        durationType: 'Half Day',
        halfDayPeriod: 'Morning',
      },
    });
    assert.equal(conflictLeave.status, 409);

    // Complementary Afternoon slot -> allowed
    const pmLeave = await apiCall(baseUrl, '/api/leaves', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        userId: dev1UserId,
        startDate: '2026-10-12',
        endDate: '2026-10-12',
        leaveType: 'Casual Leave',
        durationType: 'Half Day',
        halfDayPeriod: 'Afternoon',
      },
    });
    assert.equal(pmLeave.status, 201);

    // Peer Rohan reads leaves -> sees dev1's leaves masked for privacy
    const peerView = await apiCall(baseUrl, '/api/leaves', { cookie: dev2Cookie });
    assert.equal(peerView.status, 200);
    const maskedItem = peerView.json.leaves.find((l: any) => l.leaveId === amLeave.json.leaveId);
    assert.ok(maskedItem);
    assert.equal(maskedItem.isMaskedForPrivacy, true);
    assert.equal(maskedItem.leaveType, 'Other');
    assert.equal(maskedItem.reason, undefined);

    // Managing Admin sees unmasked reason
    const adminView = await apiCall(baseUrl, '/api/leaves', { cookie: adminCookie });
    const unmasked = adminView.json.leaves.find((l: any) => l.leaveId === amLeave.json.leaveId);
    assert.equal(unmasked.isMaskedForPrivacy, false);
    assert.equal(unmasked.reason, 'Doctor appointment');
  });

  it('supports flexible non-blocking logging, Admin attribution, closed-sprint correction audit & role-scoped reports/CSV', async () => {
    // 1. Member logs one entry and marks Complete Day, then adds another entry on the SAME day cleanly
    const ownEntry = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: dev1Cookie,
      body: {
        projectId: prjAlphaId,
        workDate: todayStr,
        fieldValues: {
          fld_summary: 'Delivered OAuth callback handler',
          fld_category: 'Development',
          fld_status: 'Completed',
        },
      },
    });
    assert.equal(ownEntry.status, 201);
    assert.equal(ownEntry.json.isAdminAttributed, false);

    const completeRes = await apiCall(baseUrl, '/api/submissions/complete-day', {
      method: 'POST',
      cookie: dev1Cookie,
      body: { workDate: todayStr },
    });
    assert.equal(completeRes.status, 201);

    // Adding another entry on completed date must NOT be blocked
    const additionalEntry = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: dev1Cookie,
      body: {
        projectId: prjAlphaId,
        workDate: todayStr,
        fieldValues: {
          fld_summary: 'Refining cache invalidation keys',
          fld_category: 'Development',
          fld_status: 'In Progress',
        },
      },
    });
    assert.equal(additionalEntry.status, 201);

    // 2. Backdating beyond memberMaxBackdateDays (14) rejected 403 for Member
    const oldBackdate = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: dev1Cookie,
      body: {
        projectId: prjAlphaId,
        workDate: '2025-01-10',
        fieldValues: {
          fld_summary: 'Too old backdate entry',
          fld_category: 'Development',
          fld_status: 'Completed',
        },
      },
    });
    assert.equal(oldBackdate.status, 403);

    // 3. Member cannot spoof targetUserId
    const spoofRes = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: dev1Cookie,
      body: {
        projectId: prjAlphaId,
        workDate: todayStr,
        targetUserId: dev2UserId,
        fieldValues: {
          fld_summary: 'Unauthorized attribution attempt',
          fld_category: 'Development',
          fld_status: 'Completed',
        },
      },
    });
    assert.equal(spoofRes.status, 403);

    // 4. Admin logs work on behalf of Priya for Closed Sprint without reason -> 400; WITH reason -> 201 + attribution
    const prevWeek = getPreviousWorkingWeek(todayStr);
    const missingReason = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        projectId: prjAlphaId,
        workDate: prevWeek.startDate,
        targetUserId: dev1UserId,
        fieldValues: {
          fld_summary: 'Patched production webhook retry queue',
          fld_category: 'Bug Fix',
          fld_status: 'Completed',
          fld_sprint: closedSprintAlphaId,
        },
      },
    });
    assert.equal(missingReason.status, 400);

    const adminAttributed = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        projectId: prjAlphaId,
        workDate: prevWeek.startDate,
        targetUserId: dev1UserId,
        historicalCorrectionReason: 'Missed historical log verified in release notes',
        fieldValues: {
          fld_summary: 'Patched production webhook retry queue',
          fld_category: 'Bug Fix',
          fld_status: 'Completed',
          fld_sprint: closedSprintAlphaId,
        },
      },
    });
    assert.equal(adminAttributed.status, 201);
    assert.equal(adminAttributed.json.userId, dev1UserId);
    assert.equal(adminAttributed.json.createdByUserId, adminUserId);
    assert.equal(adminAttributed.json.createdByRole, 'ADMIN');
    assert.equal(adminAttributed.json.isAdminAttributed, true);

    // Super Admin adds an entry to Beta Security (isolated from Alpha Admin & Members)
    const betaEntry = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: superCookie,
      body: {
        projectId: prjBetaId,
        workDate: todayStr,
        fieldValues: {
          fld_summary: 'Rotated internal KMS keys',
          fld_category: 'DevOps / Release',
          fld_status: 'Completed',
        },
      },
    });
    assert.equal(betaEntry.status, 201);

    // Dev2 (Rohan) creates a Blocked item + an own Completed item on Alpha
    await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: dev2Cookie,
      body: {
        projectId: prjAlphaId,
        workDate: todayStr,
        fieldValues: {
          fld_summary: 'Waiting on staging certificate renewal',
          fld_category: 'Testing / QA',
          fld_status: 'Blocked',
        },
      },
    });

    // Report isolation checks
    const priyaReport = await apiCall(baseUrl, '/api/reports/work', { cookie: dev1Cookie });
    assert.equal(priyaReport.status, 200);
    assert.equal(priyaReport.json.totalCount, 3);
    assert.ok(priyaReport.json.rows.every((r: any) => r.userId === dev1UserId));
    assert.equal('hours' in priyaReport.json.rows[0], false);

    const adminReport = await apiCall(baseUrl, '/api/reports/work', { cookie: adminCookie });
    assert.equal(adminReport.status, 200);
    assert.equal(
      adminReport.json.rows.some((r: any) => r.projectId === prjBetaId),
      false
    );

    const csvReport = await apiCall(baseUrl, '/api/reports/work?format=csv', {
      cookie: adminCookie,
    });
    assert.equal(csvReport.status, 200);
    assert.ok(csvReport.headers.get('content-type')?.includes('text/csv'));
    assert.ok(csvReport.text.includes('[Admin Logged]'));

    // Report preferences per user & role restriction on member column for MEMBER
    const saveMemberPref = await apiCall(baseUrl, '/api/preferences/report', {
      method: 'PUT',
      cookie: dev1Cookie,
      body: {
        columns: [
          { columnId: 'workDate', visible: true, order: 0 },
          { columnId: 'member', visible: true, order: 1 }, // Server forces false for MEMBER
          { columnId: 'summary', visible: true, order: 2 },
        ],
        pageSize: 50,
      },
    });
    assert.equal(saveMemberPref.status, 200);
    const memberCol = saveMemberPref.json.columns.find((c: any) => c.columnId === 'member');
    assert.equal(memberCol.visible, false);

    const resetPref = await apiCall(baseUrl, '/api/preferences/report', {
      method: 'DELETE',
      cookie: dev1Cookie,
    });
    assert.equal(resetPref.status, 200);
  });

  it('generates Sprint-Based Weekly Team Update strictly obeying role scope and output guardrails', async () => {
    // Member blocked 403
    const memberSummary = await apiCall(baseUrl, '/api/reports/weekly-summary', {
      method: 'POST',
      cookie: dev1Cookie,
      body: { projectId: prjAlphaId },
    });
    assert.equal(memberSummary.status, 403);

    // Admin blocked from unauthorized Beta Security project
    const unauthProjSummary = await apiCall(baseUrl, '/api/reports/weekly-summary', {
      method: 'POST',
      cookie: adminCookie,
      body: { projectId: prjBetaId },
    });
    assert.equal(unauthProjSummary.status, 403);

    // Admin generates multi-sprint summary across Active + Closed Alpha sprints
    const multiSummary = await apiCall(baseUrl, '/api/reports/weekly-summary', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        projectId: prjAlphaId,
        sprintIds: [activeSprintAlphaId, closedSprintAlphaId],
      },
    });
    assert.equal(multiSummary.status, 200);
    const txt: string = multiSummary.json.text;
    assert.ok(txt.startsWith('Weekly Team Update'));
    assert.ok(txt.includes('Work Completed'));
    assert.ok(txt.includes('Work In Progress'));
    assert.ok(txt.includes('Delivered OAuth callback handler.'));
    assert.ok(txt.includes('Patched production webhook retry queue.'));
    assert.ok(txt.includes('Refining cache invalidation keys.'));

    // Guardrails: NO Blocked work, NO employee names, NO dates, NO hours
    assert.equal(txt.includes('Waiting on staging certificate renewal'), false);
    assert.equal(txt.includes('Priya'), false);
    assert.equal(txt.includes('Rohan'), false);
    assert.equal(txt.includes('Alex'), false);
    assert.equal(txt.includes('hours'), false);
    assert.equal(/\d{4}-\d{2}-\d{2}/.test(txt), false);
    assert.equal(multiSummary.json.selectionMode, 'multi_sprint');
  });

  it('generates all 19 Google Sheets worksheet payloads cleanly', () => {
    const store = createInitialStore();
    const sheets = buildSheetRows(store);
    assert.equal(sheets.length, 19);
    assert.equal(WORKSHEET_NAMES.length, 19);
    for (const tabName of WORKSHEET_NAMES) {
      assert.ok(sheets.some((s) => s.range === `${tabName}!A1`));
    }
  });

  it('clones sprints cleanly without copying work entries or history, and prevents duplicate sprints & double submits', async () => {
    // 1. Clone closedSprintAlphaId -> creates brand-new sprint with future Mon-Fri week, never Closed, 0 entries
    const nextWeek1 = getNextWorkingWeek(todayStr);
    const nextWeek2 = getNextWorkingWeek(nextWeek1.startDate);
    const cloneRes = await apiCall(
      baseUrl,
      `/api/sprints/${closedSprintAlphaId}/clone`,
      {
        method: 'POST',
        cookie: adminCookie,
        body: {
          startDate: nextWeek2.startDate,
          endDate: nextWeek2.endDate,
          name: 'Sprint 90 (FY 27) — Cloned Release',
          status: 'Scheduled',
          idempotencyKey: 'clone-key-alpha-1',
        },
      }
    );
    assert.equal(cloneRes.status, 201);
    const clonedId = cloneRes.json.sprintId;
    assert.notEqual(clonedId, closedSprintAlphaId);
    assert.equal(cloneRes.json.projectId, prjAlphaId);
    assert.equal(cloneRes.json.status, 'Scheduled');
    assert.deepEqual(cloneRes.json.pauseHistory || [], []);

    const bootstrapAfterClone = await apiCall(baseUrl, '/api/bootstrap', {
      cookie: adminCookie,
    });
    assert.equal(bootstrapAfterClone.status, 200);
    const clonedSummary = bootstrapAfterClone.json.sprints.find(
      (s: any) => s.sprintId === clonedId
    );
    assert.ok(clonedSummary);
    assert.equal(clonedSummary.totalEntries, 0);
    assert.equal(clonedSummary.completedCount, 0);

    // Retrying with same idempotencyKey returns existing cloned sprint cleanly without duplicate
    const cloneRetry = await apiCall(
      baseUrl,
      `/api/sprints/${closedSprintAlphaId}/clone`,
      {
        method: 'POST',
        cookie: adminCookie,
        body: {
          startDate: nextWeek2.startDate,
          endDate: nextWeek2.endDate,
          name: 'Sprint 90 (FY 27) — Cloned Release',
          status: 'Scheduled',
          idempotencyKey: 'clone-key-alpha-1',
        },
      }
    );
    assert.equal(cloneRetry.status, 201);
    assert.equal(cloneRetry.json.sprintId, clonedId);

    // 2. Duplicate sprint prevention: duplicate working week -> 409 DUPLICATE_SPRINT with existingSprint
    const dupWeek = await apiCall(baseUrl, '/api/sprints', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        projectId: prjAlphaId,
        name: 'Sprint 91 (FY 27) — Duplicate Week',
        startDate: nextWeek2.startDate,
        endDate: nextWeek2.endDate,
        status: 'Scheduled',
      },
    });
    assert.equal(dupWeek.status, 409);
    assert.equal(dupWeek.json.code, 'DUPLICATE_SPRINT');
    assert.equal(dupWeek.json.existingSprint?.sprintId, clonedId);

    // Duplicate normalized sprint name in non-overlapping week -> 409 DUPLICATE_SPRINT
    const nextWeek3 = getNextWorkingWeek(nextWeek2.startDate);
    const dupName = await apiCall(baseUrl, '/api/sprints', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        projectId: prjAlphaId,
        name: '  sprint 90 (fy 27) — cloned release  ',
        startDate: nextWeek3.startDate,
        endDate: nextWeek3.endDate,
        status: 'Scheduled',
      },
    });
    assert.equal(dupName.status, 409);
    assert.equal(dupName.json.code, 'DUPLICATE_SPRINT');
    assert.equal(dupName.json.existingSprint?.sprintId, clonedId);

    // 3. Parallel race condition on identical create request (without shared idempotencyKey)
    const [raceA, raceB] = await Promise.all([
      apiCall(baseUrl, '/api/sprints', {
        method: 'POST',
        cookie: adminCookie,
        body: {
          projectId: prjAlphaId,
          name: 'Sprint 92 (FY 27) — Race Safe',
          startDate: nextWeek3.startDate,
          endDate: nextWeek3.endDate,
          status: 'Scheduled',
          idempotencyKey: 'race-key-a',
        },
      }),
      apiCall(baseUrl, '/api/sprints', {
        method: 'POST',
        cookie: adminCookie,
        body: {
          projectId: prjAlphaId,
          name: 'Sprint 92 (FY 27) — Race Safe',
          startDate: nextWeek3.startDate,
          endDate: nextWeek3.endDate,
          status: 'Scheduled',
          idempotencyKey: 'race-key-b',
        },
      }),
    ]);
    const raceStatuses = [raceA.status, raceB.status].sort();
    assert.deepEqual(raceStatuses, [201, 409]);

    // Verify SPRINT_CLONED audit event recorded
    const logsBoot = await apiCall(baseUrl, '/api/bootstrap', {
      cookie: superCookie,
    });
    assert.equal(logsBoot.status, 200);
    assert.ok(
      logsBoot.json.auditLogs.some(
        (l: any) => l.action === 'SPRINT_CLONED' && l.entityId === clonedId
      )
    );
  });

  it('blocks Members from logging/moving work onto Holidays, supports Admin Holiday Exceptions, and preserves prior work', async () => {
    const prevWeek = getPreviousWorkingWeek(todayStr);
    const holidayDate = shiftIsoDate(prevWeek.startDate, 2); // Wednesday of previous week

    // Create holiday on Wednesday of previous week
    const holCreate = await apiCall(baseUrl, '/api/holidays', {
      method: 'POST',
      cookie: superCookie,
      body: {
        name: 'Midweek Maintenance Holiday',
        startDate: holidayDate,
        endDate: holidayDate,
        holidayType: 'Company Holiday',
        scope: 'Global',
        projectIds: [],
      },
    });
    assert.equal(holCreate.status, 201);

    // Also add holiday on prevWeek.startDate (where Priya already has historical work) and confirm prior entry remains intact
    const priorHol = await apiCall(baseUrl, '/api/holidays', {
      method: 'POST',
      cookie: superCookie,
      body: {
        name: 'Retroactive Observance Day',
        startDate: prevWeek.startDate,
        endDate: prevWeek.startDate,
        holidayType: 'Public Holiday',
        scope: 'Global',
        projectIds: [],
      },
    });
    assert.equal(priorHol.status, 201);

    // Member blocked from creating new work entry on holiday (403 HOLIDAY_BLOCKED)
    const memberHolBlock = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: dev1Cookie,
      body: {
        projectId: prjAlphaId,
        workDate: holidayDate,
        fieldValues: {
          fld_summary: 'Attempted work on holiday',
          fld_category: 'Development',
          fld_status: 'Completed',
        },
      },
    });
    assert.equal(memberHolBlock.status, 403);
    assert.equal(memberHolBlock.json.code, 'HOLIDAY_BLOCKED');

    // Member creates an entry on todayStr (Active sprint), retries idempotently, then tries PATCH moving onto holidayDate -> 403
    const normalEntry = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: dev1Cookie,
      body: {
        projectId: prjAlphaId,
        workDate: todayStr,
        idempotencyKey: 'work-idem-1',
        fieldValues: {
          fld_summary: 'Valid active sprint engineering work',
          fld_category: 'Development',
          fld_status: 'Completed',
        },
      },
    });
    assert.equal(normalEntry.status, 201);

    // Duplicate retry with same idempotencyKey returns existing entry without creating duplicate
    const retryWork = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: dev1Cookie,
      body: {
        projectId: prjAlphaId,
        workDate: todayStr,
        idempotencyKey: 'work-idem-1',
        fieldValues: {
          fld_summary: 'Valid active sprint engineering work',
          fld_category: 'Development',
          fld_status: 'Completed',
        },
      },
    });
    assert.equal(retryWork.status, 201);
    assert.equal(retryWork.json.workId, normalEntry.json.workId);

    // Member blocked from PATCH moving valid entry onto holidayDate
    const moveOntoHoliday = await apiCall(
      baseUrl,
      `/api/work-entries/${normalEntry.json.workId}`,
      {
        method: 'PATCH',
        cookie: dev1Cookie,
        body: {
          workDate: holidayDate,
          fieldValues: {
            fld_summary: 'Moved to holiday attempt',
            fld_category: 'Development',
            fld_status: 'Completed',
          },
        },
      }
    );
    assert.equal(moveOntoHoliday.status, 403);
    assert.equal(moveOntoHoliday.json.code, 'HOLIDAY_BLOCKED');

    // Admin attempting to log on holiday WITHOUT holidayExceptionReason -> 400
    const adminNoReason = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        projectId: prjAlphaId,
        workDate: holidayDate,
        historicalCorrectionReason: 'Closed sprint adjustment check',
        fieldValues: {
          fld_summary: 'Urgent production hotfix deployment',
          fld_category: 'DevOps / Release',
          fld_status: 'Completed',
        },
      },
    });
    assert.equal(adminNoReason.status, 400);

    // Admin logging on holiday WITH holidayExceptionReason succeeds 201 with flags + audit
    const adminHolidayWork = await apiCall(baseUrl, '/api/work-entries', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        projectId: prjAlphaId,
        workDate: holidayDate,
        historicalCorrectionReason: 'Approved holiday release window',
        holidayExceptionReason: 'Emergency holiday release deployment approved by VP',
        fieldValues: {
          fld_summary: 'Deployed critical holiday hotfix',
          fld_category: 'DevOps / Release',
          fld_status: 'Completed',
        },
      },
    });
    assert.equal(adminHolidayWork.status, 201);
    assert.equal(adminHolidayWork.json.isHolidayException, true);
    assert.equal(
      adminHolidayWork.json.holidayExceptionReason,
      'Emergency holiday release deployment approved by VP'
    );

    // Verify historical work on prevWeek.startDate remained intact after holiday was added
    const priyaHistory = await apiCall(
      baseUrl,
      `/api/reports/work?startDate=${prevWeek.startDate}&endDate=${prevWeek.startDate}`,
      { cookie: dev1Cookie }
    );
    assert.equal(priyaHistory.status, 200);
    assert.ok(priyaHistory.json.totalCount >= 1);
    assert.ok(
      priyaHistory.json.rows[0].holidayNames.includes('Retroactive Observance Day')
    );

    // Verify Admin holiday exception row appears in reports with exception flag & audit log
    const holReport = await apiCall(
      baseUrl,
      `/api/reports/work?startDate=${holidayDate}&endDate=${holidayDate}`,
      { cookie: adminCookie }
    );
    assert.equal(holReport.status, 200);
    const excRow = holReport.json.rows.find(
      (r: any) => r.workId === adminHolidayWork.json.workId
    );
    assert.ok(excRow);
    assert.equal(excRow.isHolidayException, true);
    assert.equal(
      excRow.holidayExceptionReason,
      'Emergency holiday release deployment approved by VP'
    );

    const logsBoot = await apiCall(baseUrl, '/api/bootstrap', {
      cookie: superCookie,
    });
    assert.equal(logsBoot.status, 200);
    assert.ok(
      logsBoot.json.auditLogs.some(
        (l: any) =>
          l.action === 'HOLIDAY_WORK_EXCEPTION_LOGGED' &&
          l.entityId === adminHolidayWork.json.workId
      )
    );
  });
});
