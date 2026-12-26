import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const execFileAsync = promisify(execFile);

const rootTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-mcp-tools-test-'));
process.env.BB_SYNC_HOME = path.join(rootTemp, 'initial-home');

const store = await import('../src/store.js');
const { createMcpServer, MCP_SERVER_VERSION } = await import('../src/mcp.js');
const { canReuseCatalogForTargets } = await import('../src/jobs.js');
const { pushLocalSession } = await import('../src/push-session.js');

after(async () => {
  delete process.env.BB_RUNTIME_MODE;
  delete process.env.BB_IN_PROCESS_JOBS;
  delete process.env.STORAGE_ENCRYPTION_SECRET;

  const resolved = path.resolve(rootTemp);
  assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep));
  await fs.rm(resolved, { recursive: true, force: true });
});

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    previous.set(k, process.env[k]);
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  store.getDataDir();
  try {
    return await fn();
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    store.getDataDir();
  }
}

const EXPECTED_SERVER_TOOLS = [
  'auth_status',
  'get_announcement',
  'get_assignment',
  'get_resource',
  'list_announcements',
  'list_calendar',
  'list_course_entries',
  'list_courses',
  'list_grades',
  'list_resources',
  'list_todo',
  'read_file_content',
].sort();

const EXPECTED_LOCAL_ONLY_TOOLS = [
  'begin_login',
  'configure_downloads',
  'download_all_courses',
  'download_course',
  'download_resource',
  'get_download_status',
  'login_progress',
  'open_connection',
  'settings_read',
  'settings_update',
].sort();

const FETCH_RESTRICTED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);

async function listenFetchSafeLoopback(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number; baseUrl: string; close: () => Promise<void> }> {
  const discarded: http.Server[] = [];
  try {
    for (let i = 0; i < 5; i++) {
      const candidate = http.createServer(handler);
      await new Promise<void>(resolve => candidate.listen(0, '127.0.0.1', resolve));
      const port = (candidate.address() as AddressInfo).port;
      if (!FETCH_RESTRICTED_PORTS.has(port) && !(port >= 6000 && port <= 6063)) {
        return {
          server: candidate,
          port,
          baseUrl: `http://127.0.0.1:${port}`,
          close: async () => {
            candidate.closeAllConnections();
            await new Promise<void>(resolve => candidate.close(() => resolve()));
          },
        };
      }
      discarded.push(candidate);
    }
    throw new Error('Unable to allocate fetch-safe loopback port.');
  } finally {
    await Promise.all(discarded.map(s => new Promise<void>(r => s.close(() => r()))));
  }
}

function buildPdfBuffer(pages: string[]): Buffer {
  const objects = new Map<number, string>();
  const pageRefs: string[] = [];
  objects.set(1, '<< /Type /Catalog /Pages 2 0 R >>');
  objects.set(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  pages.forEach((text, idx) => {
    const pageObjId = 4 + idx * 2;
    const contentObjId = 5 + idx * 2;
    pageRefs.push(`${pageObjId} 0 R`);
    const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const streamBody = `BT\n/F1 12 Tf\n40 750 Td\n(${escaped}) Tj\nET`;
    objects.set(
      pageObjId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentObjId} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
    );
    objects.set(
      contentObjId,
      `<< /Length ${Buffer.byteLength(streamBody, 'latin1')} >>\nstream\n${streamBody}\nendstream`,
    );
  });

  objects.set(2, `<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pages.length} >>`);
  const maxObjId = 3 + pages.length * 2;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let id = 1; id <= maxObjId; id++) {
    offsets[id] = Buffer.byteLength(out, 'latin1');
    out += `${id} 0 obj\n${objects.get(id)!}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${maxObjId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxObjId; id++) {
    out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${maxObjId + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcVal = zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0;
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crcVal, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function buildValidPngBuffer(): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0); // width = 4
  ihdr.writeUInt32BE(4, 4); // height = 4
  ihdr[8] = 8; // bit depth = 8
  ihdr[9] = 2; // color type = RGB
  const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), 0x42);
  for (let row = 0; row < 4; row++) {
    rawScanlines[row * 13] = 0; // filter type 0
  }
  const idatData = zlib.deflateSync(rawScanlines);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idatData),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

interface BbFixtureState {
  baseUrl: string;
  validCookie: string;
  pdfBuffer: Buffer;
  pngBuffer: Buffer;
  portalHits: number;
  contentScanHits: number;
  closedCourseHits: number;
  includeDynamicFolderChild: boolean;
  close: () => Promise<void>;
}

async function startBlackboardFixture(): Promise<BbFixtureState> {
  const pdfBuffer = buildPdfBuffer([
    'Page 1: CIE6053 Architecture Lecture Notes',
    'Page 2: Systolic Array Dataflow Analysis',
    'Page 3: Roofline Model Exercises',
  ]);
  const pngBuffer = buildValidPngBuffer();
  const validCookie = 'valid_bb_fixture_cookie_020';

  const state: BbFixtureState = {
    baseUrl: '',
    validCookie,
    pdfBuffer,
    pngBuffer,
    portalHits: 0,
    contentScanHits: 0,
    closedCourseHits: 0,
    includeDynamicFolderChild: false,
    close: async () => {},
  };

  const listener = await listenFetchSafeLoopback((req, res) => {
    const hostUrl = `http://${req.headers.host}`;
    const u = new URL(req.url || '/', hostUrl);
    const cookie = req.headers.cookie || '';

    if (!cookie.includes(`JSESSIONID=${validCookie}`)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><input type="password" name="password"></body></html>');
      return;
    }

    // Portal courses
    if (u.pathname.startsWith('/webapps/portal/')) {
      state.portalHits++;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`
        <a href="/webapps/login/?action=logout">Logout</a>
        <div id="_22_1termCourses_noterm">
          <h3>Courses where you are: Student</h3>
          <ul class="courseListing">
            <li>
              <a href="/webapps/blackboard/execute/launcher?type=Course&id=_18488_1&url=">CIE605326104808: CIE6053: AI Chips</a>
              <div class="courseInformation"><span class="courseRole">Instructor:</span><span class="name">Prof. WANG;</span></div>
            </li>
            <li>
              <a href="/webapps/blackboard/execute/launcher?type=Course&id=_18491_1&url=">CEC500025204660: CEC5000: Academic Ethics</a>
              <div class="courseInformation"><span class="courseRole">Instructor:</span><span class="name">Prof. CHEN;</span></div>
            </li>
            <li class="unavailable">
              <a href="/webapps/blackboard/execute/launcher?type=Course&id=_18494_1&url=">CSC300224301001: CSC3002: Legacy C++ (not currently available)</a>
            </li>
          </ul>
        </div>
      `);
      return;
    }

    // Course launcher
    if (u.pathname === '/webapps/blackboard/execute/launcher') {
      const cid = u.searchParams.get('id') || '_18488_1';
      if (cid === '_18494_1') {
        state.closedCourseHits++;
        res.writeHead(403, { 'content-type': 'text/html' });
        res.end('<html>Course unavailable</html>');
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': `JSESSIONID=${validCookie}; Path=/webapps/blackboard`,
      });
      res.end(`
        <a href="/webapps/login/?action=logout">Logout</a>
        <ul id="courseMenuPalette_contents">
          <li id="paletteItem:_301_1"><a href="/webapps/blackboard/content/listContent.jsp?course_id=${cid}&content_id=_10_1">Content</a></li>
          <li id="paletteItem:_302_1"><a href="/webapps/bb-mygrades-BBLEARN/myGrades?course_id=${cid}&stream_name=mygrades&is_stream=false">My Grades</a></li>
          <li id="paletteItem:_303_1"><a href="/webapps/calendar/viewCourse?course_id=${cid}">Calendar</a></li>
        </ul>
        <div id="module:_1_1"><h2>My Announcements</h2></div>
        <div id="module:_58_1"><h2>To Do</h2><div id="todoModule"></div></div>
        <script src="/javascript/dwr/engine.js"></script>
      `);
      return;
    }

    // Content list
    if (u.pathname === '/webapps/blackboard/content/listContent.jsp') {
      state.contentScanHits++;
      const cid = u.searchParams.get('course_id') || '_18488_1';
      if (cid === '_18494_1') {
        state.closedCourseHits++;
        res.writeHead(403);
        res.end('Unavailable');
        return;
      }
      const contentId = u.searchParams.get('content_id') || '_10_1';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (contentId === '_201_1') {
        res.end(`
          <a href="/webapps/login/?action=logout">Logout</a>
          <ul id="content_listContainer">
            <li id="contentListItem:_202_1">
              <img class="item_icon" alt="Item" src="/images/ci/item.gif">
              <h3>Week 2 Reading Note</h3>
              <div class="details"><p>Read chapter 3 before lab.</p></div>
            </li>
            ${
              state.includeDynamicFolderChild
                ? `<li id="contentListItem:_203_1">
                    <img class="item_icon" alt="File" src="/images/ci/file.gif">
                    <h3><a href="/bbcswebdav/pid-203-dt-content-rid-503_1/xid-503_1">Week 2 Addendum</a></h3>
                  </li>`
                : ''
            }
          </ul>
        `);
        return;
      }
      res.end(`
        <a href="/webapps/login/?action=logout">Logout</a>
        <ul id="content_listContainer">
          <li id="contentListItem:_101_1">
            <img class="item_icon" alt="File" src="/images/ci/file.gif">
            <h3><a href="/bbcswebdav/pid-101-dt-content-rid-501_1/xid-501_1">Lecture 01 Slides</a></h3>
          </li>
          <li id="contentListItem:_102_1">
            <img class="item_icon" alt="File" src="/images/ci/file.gif">
            <h3><a href="/bbcswebdav/pid-102-dt-content-rid-502_1/xid-502_1">Architecture Diagram</a></h3>
          </li>
          <li id="contentListItem:_201_1">
            <img class="item_icon" alt="Content Folder" src="/images/ci/folder.gif">
            <h3><a href="/webapps/blackboard/content/listContent.jsp?course_id=${cid}&content_id=_201_1">Week 2 Folder</a></h3>
          </li>
          <li id="contentListItem:_680004_1">
            <img class="item_icon" alt="Assignment" src="/images/ci/assign.gif">
            <h3><a href="/webapps/assignment/uploadAssignment?course_id=${cid}&content_id=_680004_1&group_id=&mode=view">HW1: Systolic Array</a></h3>
            <div class="details"><p>Complete RTL design.</p></div>
          </li>
        </ul>
      `);
      return;
    }

    // Announcements
    if (u.pathname === '/webapps/blackboard/execute/announcement') {
      const cid = u.searchParams.get('course_id') || '_18488_1';
      if (cid === '_18494_1') {
        state.closedCourseHits++;
        res.writeHead(403);
        res.end('Unavailable');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`
        <a href="/webapps/login/?action=logout">Logout</a>
        <ul id="announcementList">
          <li id="_114458_1">
            <h3 class="item">Syllabus &amp; Diagram Posted (${cid})</h3>
            <div class="details">
              <p><span>Posted on: Wednesday, November 4, 2026 10:00:00 AM CST</span></p>
              <div class="vtbegenerated">
                <p>Review the lecture PDF and PNG diagram.</p>
                <a href="/bbcswebdav/pid-101-dt-content-rid-501_1/xid-501_1">CIE6053_Syllabus.pdf</a>
                <a href="/bbcswebdav/pid-102-dt-content-rid-502_1/xid-502_1">Systolic_Diagram.png</a>
              </div>
            </div>
            <div class="announcementInfo"><p><span>Posted by:</span> Prof. WANG</p></div>
          </li>
        </ul>
      `);
      return;
    }

    // DWR To Do
    if (u.pathname === '/javascript/dwr/engine.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end('dwr.engine._origScriptSessionId="dwr_mcp_1";');
      return;
    }
    if (u.pathname.endsWith('NautilusViewService.getViewInfo.dwr')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(`throw 'allowScriptTagRemoting is false.';
var s0=[];var s1={};s0[0]=s1;
s1.title="HW1: Systolic Array";s1.courseId=18488;s1.courseContentId=680004;s1.sourceId="_114956_1";s1.sourceType="AS";s1.eventType="DUE";s1.recipientType="RECEIVER";s1.seen=false;s1.dueDate=new Date(1797300000000);
dwr.engine._remoteHandleCallback('0','0',{notifications:s0,errorMessage:null});`);
      return;
    }

    // Assignment view
    if (u.pathname === '/webapps/assignment/uploadAssignment') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`
        <a href="/webapps/login/?action=logout">Logout</a>
        <h1 id="pageTitleText">Upload Assignment: HW1: Systolic Array</h1>
        <div id="stepcontent1">
          <li id="metadata">
            <div class="metaSection"><div class="metaLabel">Due Date</div><div class="metaField">Tuesday, December 15, 2026<span>11:59 PM</span></div></div>
            <div class="metaSection"><div class="metaLabel">Points Possible</div><div class="metaField">100</div></div>
          </li>
          <li id="instructions"><div class="field"><div class="vtbegenerated"><p>Submit RTL and report.</p></div></div></li>
        </div>
      `);
      return;
    }

    // My Grades
    if (u.pathname === '/webapps/bb-mygrades-BBLEARN/myGrades') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`
        <a href="/webapps/login/?action=logout">Logout</a>
        <div id="grades_wrapper">
          <div id="_114956_1" class="sortable_item_row graded_item_row row">
            <div class="cell gradable">
              <a href="/webapps/assignment/uploadAssignment?course_id=_18488_1&content_id=_680004_1&mode=view">HW1: Systolic Array</a>
              <div class="dueDate">Due: Dec 15, 2026 11:59 PM</div>
              <div class="itemCat">Category: Assignment</div>
            </div>
            <div class="cell activity">
              <span class="lastActivityDate">Dec 16, 2026 3:00 PM</span>
              <span class="activityType">Graded</span>
            </div>
            <div class="cell grade">
              <span class="grade">96.5</span>
              <span class="pointsPossible">/100</span>
            </div>
          </div>
          <div id="comment__114956_1"><div class="vtbegenerated"><p>Accurate systolic timing model.</p></div></div>
        </div>
      `);
      return;
    }

    if (u.pathname === '/learn/api/public/v2/courses/_18488_1/gradebook/columns') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          results: [
            {
              id: '_114956_1',
              name: 'HW1: Systolic Array',
              contentId: '_680004_1',
              score: { possible: 100 },
            },
          ],
        }),
      );
      return;
    }

    // Calendar
    if (u.pathname === '/webapps/calendar/calendarData/selectedCalendarEvents') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'cal_ev_1',
            itemSourceId: '_114956_1',
            itemSourceType: 'blackboard.platform.gradebook2.GradableItem',
            calendarId: 'CIE605326104808',
            calendarName: 'CIE6053: AI Chips',
            title: 'HW1: Systolic Array Due',
            start: '2026-12-15T15:00:00.000Z',
            end: '2026-12-15T15:59:00.000Z',
            location: 'Blackboard Submission',
          },
          {
            id: 'cal_ev_2',
            itemSourceId: '_220001_1',
            itemSourceType: 'blackboard.platform.calendar.CalendarEntry',
            calendarId: 'CEC500025204660',
            calendarName: 'CEC5000: Academic Ethics',
            title: 'Ethics Seminar',
            start: '2026-12-10T06:00:00.000Z',
            end: '2026-12-10T08:00:00.000Z',
          },
        ]),
      );
      return;
    }

    // WebDAV PDF file
    if (u.pathname === '/bbcswebdav/pid-101-dt-content-rid-501_1/xid-501_1') {
      if (req.headers['if-none-match'] === '"pdf-v1"') {
        res.writeHead(304, { etag: '"pdf-v1"' });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="CIE6053_Syllabus.pdf"',
        'content-length': String(pdfBuffer.length),
        etag: '"pdf-v1"',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(pdfBuffer);
      return;
    }

    // WebDAV PNG file
    if (u.pathname === '/bbcswebdav/pid-102-dt-content-rid-502_1/xid-502_1') {
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-disposition': 'inline; filename="Systolic_Diagram.png"',
        'content-length': String(pngBuffer.length),
        etag: '"png-v1"',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(pngBuffer);
      return;
    }

    // Dynamic child PDF added later inside Week 2 Folder (_201_1)
    if (u.pathname === '/bbcswebdav/pid-203-dt-content-rid-503_1/xid-503_1') {
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="Week2_Addendum.pdf"',
        'content-length': String(pdfBuffer.length),
        etag: '"pdf-addendum-v1"',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(pdfBuffer);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  state.baseUrl = listener.baseUrl;
  state.close = listener.close;
  return state;
}

async function connectInMemoryMcp(mode: 'local' | 'server') {
  const server = createMcpServer({ mode });
  const client = new Client({ name: `bb-mcp-test-${mode}`, version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    server,
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('mode: server exposes exact 12 read-only channel tools, omits finish_login & local tools, and strips host paths from auth_status / list_resources / get_resource', async () => {
  const home = path.join(rootTemp, 'server-mode-home');
  const secretHostDlDir = path.join(rootTemp, 'secret-host-filesystem-root');
  const fixture = await startBlackboardFixture();

  await withEnv(
    {
      BB_SYNC_HOME: home,
      BB_RUNTIME_MODE: 'server',
      STORAGE_ENCRYPTION_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    },
    async () => {
      await store.writeJson(path.join(home, 'config.json'), {
        baseUrl: fixture.baseUrl,
        downloadRoot: secretHostDlDir,
        courseDirectories: { _18488_1: path.join(secretHostDlDir, 'CIE6053-Private') },
        browserChannel: 'msedge',
      });

      const conn = await connectInMemoryMcp('server');
      try {
        assert.equal(conn.client.getServerVersion()?.version, MCP_SERVER_VERSION);
        assert.equal(MCP_SERVER_VERSION, '0.2.0');

        const listed = await conn.client.listTools();
        // Default createMcpServer() with no explicit mode must also resolve 'server' from BB_RUNTIME_MODE=server
        const defaultEnvServer = createMcpServer();
        const defaultEnvClient = new Client({ name: 'bb-env-mode-probe', version: '1.0.0' });
        const [envClientT, envServerT] = InMemoryTransport.createLinkedPair();
        await Promise.all([
          defaultEnvServer.connect(envServerT),
          defaultEnvClient.connect(envClientT),
        ]);
        try {
          const envTools = (await defaultEnvClient.listTools()).tools.map(t => t.name).sort();
          assert.deepEqual(envTools, EXPECTED_SERVER_TOOLS);
        } finally {
          await defaultEnvClient.close();
          await defaultEnvServer.close();
        }
        const names = listed.tools.map(t => t.name).sort();
        assert.deepEqual(names, EXPECTED_SERVER_TOOLS);
        assert.equal(names.length, 12);
        assert.equal(names.includes('finish_login'), false);
        for (const localTool of EXPECTED_LOCAL_ONLY_TOOLS) {
          assert.equal(names.includes(localTool), false, `Server mode leaked ${localTool}`);
        }
        for (const tool of listed.tools) {
          assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must be readOnly`);
        }

        // Unauthenticated auth_status in server mode: no dataDirectory, clear push-session guidance
        const unauthRes = await conn.client.callTool({ name: 'auth_status', arguments: {} });
        assert.ok(!unauthRes.isError);
        assert.equal(unauthRes.structuredContent, undefined);
        const unauthText = (unauthRes.content as any[])[0].text as string;
        assert.ok(!unauthText.includes(home));
        assert.ok(!unauthText.includes('begin_login'));
        assert.ok(unauthText.includes('push-session'));
        const unauthPayload = JSON.parse(unauthText);
        assert.equal(unauthPayload.mode, 'server');
        assert.equal(unauthPayload.healthState, 'reauth_required');
        assert.equal(unauthPayload.authenticated, false);
        assert.equal('dataDirectory' in unauthPayload, false);

        // Seed valid encrypted school session AND a local receipt containing a host path
        await store.writeSessionState(
          {
            cookies: [
              {
                name: 'JSESSIONID',
                value: fixture.validCookie,
                domain: '127.0.0.1',
                path: '/',
                expires: -1,
                httpOnly: true,
                secure: false,
                sameSite: 'Lax',
              },
            ],
            origins: [],
          },
          path.join(home, 'storage-state.json'),
        );

        const mappedCourseRoot = path.resolve(path.join(secretHostDlDir, 'CIE6053-Private'));
        const leakedFilePath = path.join(mappedCourseRoot, 'CIE6053_Syllabus.pdf');
        await store.writeJson(
          path.join(home, 'receipts', `${store.key(mappedCourseRoot + '_18488_1:_101_1')}.json`),
          {
            resourceId: '_18488_1:_101_1',
            file: leakedFilePath,
            hash: 'deadbeef',
            bytes: fixture.pdfBuffer.length,
            savedAt: new Date().toISOString(),
          },
        );

        // Authenticated auth_status in server mode
        const authRes = await conn.client.callTool({ name: 'auth_status', arguments: {} });
        assert.ok(!authRes.isError);
        assert.equal(authRes.structuredContent, undefined);
        const authText = (authRes.content as any[])[0].text as string;
        assert.ok(!authText.includes(home));
        const authPayload = JSON.parse(authText);
        assert.equal(authPayload.mode, 'server');
        assert.equal(authPayload.healthState, 'healthy');
        assert.equal(authPayload.authenticated, true);
        assert.equal(authPayload.connection, 'connected');
        assert.equal(authPayload.recovered, false);
        assert.equal('dataDirectory' in authPayload, false);

        // list_resources: default refresh=false performs initial scan on cold cache, then reuses cache on 2nd call, and strips localFile!
        assert.equal(fixture.contentScanHits, 0);
        const resList1 = await conn.client.callTool({
          name: 'list_resources',
          arguments: { course_id: 'CIE6053' },
        });
        assert.ok(!resList1.isError);
        assert.equal(resList1.structuredContent, undefined);
        const scansAfterInitial = fixture.contentScanHits;
        assert.ok(scansAfterInitial > 0);
        const resList1Text = (resList1.content as any[])[0].text as string;
        assert.ok(!resList1Text.includes(secretHostDlDir));
        assert.ok(!resList1Text.includes(leakedFilePath));
        const resList1Json = JSON.parse(resList1Text);
        assert.equal(resList1Json.cached, false);
        for (const item of resList1Json.resources) {
          assert.equal('localFile' in item, false, 'localFile must be stripped in server mode');
        }

        const resList2 = await conn.client.callTool({
          name: 'list_resources',
          arguments: { course_id: 'CIE6053' },
        });
        assert.ok(!resList2.isError);
        assert.equal(
          fixture.contentScanHits,
          scansAfterInitial,
          'Second list_resources must reuse cached catalog',
        );
        assert.equal(JSON.parse((resList2.content as any[])[0].text).cached, true);

        // get_resource: default refresh=false, probe_files=true, strips localFile
        const getRes = await conn.client.callTool({
          name: 'get_resource',
          arguments: { course_id: 'CIE6053', resource_id: '_18488_1:_101_1' },
        });
        assert.ok(!getRes.isError);
        assert.equal(getRes.structuredContent, undefined);
        const getResText = (getRes.content as any[])[0].text as string;
        assert.ok(!getResText.includes(secretHostDlDir));
        assert.ok(!getResText.includes(leakedFilePath));
        const getResJson = JSON.parse(getResText);
        assert.equal(getResJson.cached, true);
        assert.equal(getResJson.resource.resolvedFileName, 'CIE6053_Syllabus.pdf');
        assert.equal(getResJson.resource.mimeType, 'application/pdf');
        assert.equal(getResJson.resource.sizeBytes, fixture.pdfBuffer.length);
        assert.equal('localFile' in getResJson.resource, false);
      } finally {
        await conn.close();
        await fixture.close();
      }
    },
  );
});

test('mode: local exposes full connection + download tools, filters courses, reuses cached catalog on download_resource, and supports new CLI subcommands', async () => {
  const home = path.join(rootTemp, 'local-mode-home');
  const dlRoot = path.join(rootTemp, 'local-downloads');
  const fixture = await startBlackboardFixture();

  await withEnv(
    {
      BB_SYNC_HOME: home,
      BB_RUNTIME_MODE: undefined,
      BB_IN_PROCESS_JOBS: '1',
    },
    async () => {
      await store.writeJson(path.join(home, 'config.json'), {
        baseUrl: fixture.baseUrl,
        downloadRoot: dlRoot,
        courseDirectories: {},
        browserChannel: 'msedge',
      });
      await store.writeJson(path.join(home, 'storage-state.json'), {
        cookies: [
          {
            name: 'JSESSIONID',
            value: fixture.validCookie,
            domain: '127.0.0.1',
            path: '/',
            expires: -1,
            httpOnly: true,
            secure: false,
            sameSite: 'Lax',
          },
        ],
        origins: [],
      });

      const conn = await connectInMemoryMcp('local');
      try {
        const listed = await conn.client.listTools();
        const names = listed.tools.map(t => t.name).sort();
        const expectedAll = [...EXPECTED_SERVER_TOOLS, ...EXPECTED_LOCAL_ONLY_TOOLS].sort();
        assert.deepEqual(names, expectedAll);
        assert.equal(names.includes('finish_login'), false);

        // Default createMcpServer() with BB_RUNTIME_MODE unset must resolve 'local'
        const defaultLocalServer = createMcpServer();
        const defaultLocalClient = new Client({ name: 'bb-local-default-probe', version: '1.0.0' });
        const [locClientT, locServerT] = InMemoryTransport.createLinkedPair();
        await Promise.all([
          defaultLocalServer.connect(locServerT),
          defaultLocalClient.connect(locClientT),
        ]);
        try {
          const locTools = (await defaultLocalClient.listTools()).tools.map(t => t.name).sort();
          assert.deepEqual(locTools, expectedAll);
        } finally {
          await defaultLocalClient.close();
          await defaultLocalServer.close();
        }

        // Only outputSchema tools (settings_read / settings_update) attach structuredContent
        const settingsRes = await conn.client.callTool({ name: 'settings_read', arguments: {} });
        assert.ok(!settingsRes.isError);
        assert.ok(settingsRes.structuredContent);

        // list_courses filtering by only_available & term
        const allCoursesRes = await conn.client.callTool({
          name: 'list_courses',
          arguments: { refresh: true },
        });
        assert.equal(allCoursesRes.structuredContent, undefined);
        const allCourses = JSON.parse((allCoursesRes.content as any[])[0].text).courses;
        assert.equal(allCourses.length, 3);

        const availCoursesRes = await conn.client.callTool({
          name: 'list_courses',
          arguments: { refresh: false, only_available: true },
        });
        const availCourses = JSON.parse((availCoursesRes.content as any[])[0].text).courses;
        assert.equal(availCourses.length, 2);
        assert.ok(availCourses.every((c: any) => c.available === true));

        const termCoursesRes = await conn.client.callTool({
          name: 'list_courses',
          arguments: { refresh: false, term: 'AY2026-27 Term 1' },
        });
        const termCourses = JSON.parse((termCoursesRes.content as any[])[0].text).courses;
        assert.equal(termCourses.length, 1);
        assert.equal(termCourses[0].code, 'CIE6053');

        // list_announcements & list_todo skip unavailable courses by default (only_available=true)
        const annList = await conn.client.callTool({
          name: 'list_announcements',
          arguments: {},
        });
        assert.ok(!annList.isError);
        assert.equal(fixture.closedCourseHits, 0);

        const todoList = await conn.client.callTool({
          name: 'list_todo',
          arguments: {},
        });
        assert.ok(!todoList.isError);
        assert.equal(fixture.closedCourseHits, 0);

        // Seed catalog cache via list_resources, then verify download_resource reuses cached catalog for leaf file WITHOUT rescanning!
        await conn.client.callTool({
          name: 'list_resources',
          arguments: { course_id: 'CIE6053' },
        });
        const scansBeforeDownload = fixture.contentScanHits;
        assert.ok(scansBeforeDownload > 0);

        const dlJobRes = await conn.client.callTool({
          name: 'download_resource',
          arguments: { course_id: 'CIE6053', resource_id: '_18488_1:_101_1' },
        });
        assert.ok(!dlJobRes.isError);
        const jobId = JSON.parse((dlJobRes.content as any[])[0].text).id;

        let finalJob: any;
        for (let i = 0; i < 50; i++) {
          const statusRes = await conn.client.callTool({
            name: 'get_download_status',
            arguments: { job_id: jobId },
          });
          finalJob = JSON.parse((statusRes.content as any[])[0].text);
          if (['completed', 'partial', 'failed'].includes(finalJob.status)) {
            break;
          }
          await new Promise(r => setTimeout(r, 50));
        }
        assert.equal(finalJob.status, 'completed');
        assert.equal(
          fixture.contentScanHits,
          scansBeforeDownload,
          'download_resource must reuse cached catalog when target leaf file resource_id hits clean cache',
        );

        // Unit boundary checks on canReuseCatalogForTargets (partial warnings, folder, expired page vs fresh page)
        const sampleCourse = {
          id: '_18488_1',
          code: 'CIE6053',
          name: 'CIE6053',
          url: fixture.baseUrl,
        };
        const sampleCatalogBase = {
          course: sampleCourse,
          resources: [
            {
              id: '_18488_1:f1',
              courseId: '_18488_1',
              name: 'F',
              kind: 'file' as const,
              url: fixture.baseUrl,
              path: ['F'],
            },
            {
              id: '_18488_1:dir1',
              courseId: '_18488_1',
              name: 'D',
              kind: 'folder' as const,
              url: fixture.baseUrl,
              path: ['D'],
            },
            {
              id: '_18488_1:p1',
              courseId: '_18488_1',
              name: 'P',
              kind: 'page' as const,
              url: fixture.baseUrl,
              path: ['P'],
              body: 'note',
            },
          ],
          scannedAt: new Date().toISOString(),
          warnings: [] as string[],
        };
        assert.equal(canReuseCatalogForTargets(sampleCatalogBase, ['_18488_1:f1']), true);
        assert.equal(canReuseCatalogForTargets(sampleCatalogBase, ['_18488_1:dir1']), false);
        assert.equal(canReuseCatalogForTargets(sampleCatalogBase, ['_18488_1:p1']), true);
        assert.equal(
          canReuseCatalogForTargets(
            {
              ...sampleCatalogBase,
              scannedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
            },
            ['_18488_1:p1'],
          ),
          false,
        );
        assert.equal(
          canReuseCatalogForTargets(
            { ...sampleCatalogBase, warnings: ['partial folder timeout'] },
            ['_18488_1:f1'],
          ),
          false,
        );

        // Dynamic folder regression: add a new child file inside cached folder _18488_1:_201_1 on the server,
        // then call download_resource on that folder ID -> MUST trigger live rescan and download the new child file!
        fixture.includeDynamicFolderChild = true;
        const scansBeforeFolderDl = fixture.contentScanHits;
        const folderJobRes = await conn.client.callTool({
          name: 'download_resource',
          arguments: { course_id: 'CIE6053', resource_id: '_18488_1:_201_1' },
        });
        assert.ok(!folderJobRes.isError);
        const folderJobId = JSON.parse((folderJobRes.content as any[])[0].text).id;
        let finishedFolderJob: any;
        for (let i = 0; i < 50; i++) {
          finishedFolderJob = JSON.parse(
            (
              (
                await conn.client.callTool({
                  name: 'get_download_status',
                  arguments: { job_id: folderJobId },
                })
              ).content as any[]
            )[0].text,
          );
          if (['completed', 'partial', 'failed'].includes(finishedFolderJob.status)) {
            break;
          }
          await new Promise(r => setTimeout(r, 50));
        }
        assert.equal(finishedFolderJob.status, 'completed');
        assert.ok(
          fixture.contentScanHits > scansBeforeFolderDl,
          'download_resource on a folder ID must perform a live scan rather than reusing stale folder cache',
        );
        const newChildDownload = finishedFolderJob.results.find(
          (r: any) => r.id === '_18488_1:_203_1',
        );
        assert.ok(newChildDownload, 'Newly added child file inside folder must be discovered and downloaded');
        assert.equal(newChildDownload.status, 'downloaded');
        assert.ok(newChildDownload.file.endsWith('Week2_Addendum.pdf'));
        const newChildStat = await fs.stat(newChildDownload.file);
        assert.equal(newChildStat.size, fixture.pdfBuffer.length);

        // When target resource_id is NOT in cached catalog, jobs.ts also falls back to live scan
        const scansBeforeMiss = fixture.contentScanHits;
        const missedJobRes = await conn.client.callTool({
          name: 'download_resource',
          arguments: { course_id: 'CIE6053', resource_id: '_18488_1:_missing_999_1' },
        });
        const missedJobId = JSON.parse((missedJobRes.content as any[])[0].text).id;
        for (let i = 0; i < 50; i++) {
          const st = JSON.parse(
            (
              (
                await conn.client.callTool({
                  name: 'get_download_status',
                  arguments: { job_id: missedJobId },
                })
              ).content as any[]
            )[0].text,
          );
          if (['completed', 'partial', 'failed'].includes(st.status)) {
            break;
          }
          await new Promise(r => setTimeout(r, 50));
        }
        assert.ok(
          fixture.contentScanHits > scansBeforeMiss,
          'Uncached resource_id must trigger live course scan',
        );

        // In local mode, list_resources retains localFile path
        const localResList = JSON.parse(
          (
            (
              await conn.client.callTool({
                name: 'list_resources',
                arguments: { course_id: 'CIE6053' },
              })
            ).content as any[]
          )[0].text,
        );
        const downloadedItem = localResList.resources.find(
          (r: any) => r.id === '_18488_1:_101_1',
        );
        assert.equal(downloadedItem.downloaded, true);
        assert.ok(typeof downloadedItem.localFile === 'string' && downloadedItem.localFile.length > 0);

        // Verify new CLI subcommands: grades, calendar, read-file
        const cliPath = path.resolve('src/cli.ts');
        const cliEnv = { ...process.env, BB_SYNC_HOME: home };

        const gradesCli = await execFileAsync(
          process.execPath,
          ['--import', 'tsx', cliPath, 'grades', 'CIE6053'],
          { env: cliEnv },
        );
        const gradesOut = JSON.parse(gradesCli.stdout);
        assert.equal(gradesOut.items.length, 1);
        assert.equal(gradesOut.items[0].score, 96.5);

        const calCli = await execFileAsync(
          process.execPath,
          [
            '--import',
            tsxLoaderArg(),
            cliPath,
            'calendar',
            'CIE6053',
            '--start',
            '2026-12-01T00:00:00Z',
            '--end',
            '2026-12-31T23:59:59Z',
            '--limit',
            '5',
          ],
          { env: cliEnv },
        );
        const calOut = JSON.parse(calCli.stdout);
        assert.equal(calOut.events.length, 1);
        assert.equal(calOut.events[0].title, 'HW1: Systolic Array Due');

        const readFileCli = await execFileAsync(
          process.execPath,
          [
            '--import',
            'tsx',
            cliPath,
            'read-file',
            'CIE6053',
            '_18488_1:_101_1',
            '--page',
            '1-2',
          ],
          { env: cliEnv },
        );
        const readFileOut = JSON.parse(readFileCli.stdout);
        assert.equal(readFileOut.format, 'pdf');
        assert.equal(readFileOut.pages.length, 2);

        // Build full dist/main.mjs bundle and test cross-process CLI execution WITHOUT config.json:
        // 1) Bundled dist/main.mjs exits 0 with empty stderr (even if OAuth env vars are present, server.ts / push-session.ts must NOT auto-start).
        // 2) Process 1 signs attachmentRef via `announcement`; Process 2 verifies `--ref` via `attachment-secret.json` without creating config.json!
        await execFileAsync(process.execPath, [path.resolve('scripts/bundle.mjs')]);
        const bundledMainPath = path.resolve('plugins/cuhksz-blackboard/dist/main.mjs');
        const noConfigCliHome = path.join(rootTemp, 'no-config-cross-proc-cli-home');
        await store.writeJson(path.join(noConfigCliHome, 'storage-state.json'), {
          cookies: [
            {
              name: 'JSESSIONID',
              value: fixture.validCookie,
              domain: '127.0.0.1',
              path: '/',
              expires: -1,
              httpOnly: true,
              secure: false,
              sameSite: 'Lax',
            },
          ],
          origins: [],
        });

        const noConfigCliEnv = {
          ...process.env,
          BB_SYNC_HOME: noConfigCliHome,
          BB_BASE_URL: fixture.baseUrl,
          STORAGE_ENCRYPTION_SECRET: undefined,
          // Deliberately populate OAuth env vars to prove bundled dist/main.mjs never auto-starts server.ts!
          GITHUB_CLIENT_ID: 'should-not-start-http-server',
          GITHUB_CLIENT_SECRET: 'should-not-start-http-server',
          JWT_SIGNING_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        };
        delete (noConfigCliEnv as Record<string, unknown>).STORAGE_ENCRYPTION_SECRET;

        const proc1Ann = await execFileAsync(
          process.execPath,
          [bundledMainPath, 'announcement', '_18488_1:_114458_1'],
          { env: noConfigCliEnv as NodeJS.ProcessEnv, timeout: 15_000 },
        );
        assert.equal(proc1Ann.stderr, '');
        assert.equal(
          await fs.stat(path.join(noConfigCliHome, 'config.json')).catch(() => null),
          null,
          'Read-only CLI announcement call must NOT create config.json',
        );
        assert.ok(
          await fs.stat(path.join(noConfigCliHome, 'attachment-secret.json')).catch(() => null),
          'attachment-secret.json must be persisted for cross-process verification',
        );
        const proc1Json = JSON.parse(proc1Ann.stdout);
        const issuedRef = proc1Json.announcement.links.find((l: any) =>
          l.name.endsWith('.pdf'),
        )?.attachmentRef;
        assert.ok(issuedRef?.startsWith('att1.'));

        const proc2Read = await execFileAsync(
          process.execPath,
          [bundledMainPath, 'read-file', '--ref', issuedRef, '--page', '1-2'],
          { env: noConfigCliEnv as NodeJS.ProcessEnv, timeout: 15_000 },
        );
        assert.equal(proc2Read.stderr, '');
        assert.equal(
          await fs.stat(path.join(noConfigCliHome, 'config.json')).catch(() => null),
          null,
          'Read-only CLI read-file --ref call must NOT create config.json',
        );
        const proc2Json = JSON.parse(proc2Read.stdout);
        assert.equal(proc2Json.ok, true);
        assert.equal(proc2Json.format, 'pdf');
        assert.equal(proc2Json.pages.length, 2);
        assert.ok(proc2Json.pages[0].text.includes('CIE6053 Architecture Lecture Notes'));
      } finally {
        await conn.close();
        await fixture.close();
      }
    },
  );
});

function tsxLoaderArg(): string {
  return 'tsx';
}

test('standalone build/server/server.mjs HTTP /mcp end-to-end: 12 tools, PDF pagination without structuredContent, PNG multimodal image block without base64 JSON bloat, list_grades, list_calendar, and get_announcement course_id inference', async () => {
  const serverHome = path.join(rootTemp, 'standalone-http-server-home');
  const localPushHome = path.join(rootTemp, 'local-push-source-home');
  const fixture = await startBlackboardFixture();

  // Mock GitHub OAuth upstream for real Bearer JWT acquisition
  const codeToToken = new Map<string, string>();
  const mockGh = await listenFetchSafeLoopback((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/login/oauth/authorize') {
      const cb = new URL(u.searchParams.get('redirect_uri')!);
      const code = `gh_code_${crypto.randomUUID()}`;
      codeToToken.set(code, `gho_${crypto.randomUUID()}`);
      cb.searchParams.set('code', code);
      cb.searchParams.set('state', u.searchParams.get('state') || '');
      res.writeHead(302, { location: cb.href });
      res.end();
      return;
    }
    if (req.method === 'POST' && u.pathname === '/login/oauth/access_token') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const tok = codeToToken.get(params.get('code') || '') || '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: tok, token_type: 'bearer' }));
      });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/user') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 271051905, login: 'Aice-Chen' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Ensure build/server/server.mjs reflects latest src/ even if npm test runs before npm run build
  await execFileAsync(process.execPath, [
    path.resolve('scripts/bundle.mjs'),
    '--server-only',
  ]);
  const serverBundlePath = path.resolve('build/server/server.mjs');

  await store.writeJson(path.join(serverHome, 'config.json'), {
    baseUrl: fixture.baseUrl,
    downloadRoot: path.join(serverHome, 'unused-dl'),
    courseDirectories: {},
    browserChannel: 'msedge',
  });
  await store.writeJson(path.join(localPushHome, 'config.json'), {
    baseUrl: fixture.baseUrl,
    downloadRoot: path.join(localPushHome, 'dl'),
    courseDirectories: {},
    browserChannel: 'msedge',
  });
  const localStateFile = path.join(localPushHome, 'storage-state.json');
  await store.writeJson(localStateFile, {
    cookies: [
      {
        name: 'JSESSIONID',
        value: fixture.validCookie,
        domain: '127.0.0.1',
        path: '/',
        expires: -1,
        httpOnly: true,
        secure: false,
        sameSite: 'Lax',
      },
    ],
    origins: [],
  });

  const pushToken = 'push-token-v020-integration-test';
  const child = spawn(process.execPath, [serverBundlePath], {
    env: {
      ...process.env,
      BB_RUNTIME_MODE: 'server',
      BB_SYNC_HOME: serverHome,
      HOST: '127.0.0.1',
      PORT: '0',
      GITHUB_CLIENT_ID: 'gh-client-020',
      GITHUB_CLIENT_SECRET: 'gh-secret-020',
      GITHUB_OAUTH_BASE_URL: mockGh.baseUrl,
      GITHUB_API_BASE_URL: mockGh.baseUrl,
      ALLOWED_GITHUB_ID: '271051905',
      ALLOWED_GITHUB_LOGIN: 'Aice-Chen',
      JWT_SIGNING_KEY: 'jwt-signing-key-for-standalone-server-mjs-test-020-64bytes!!',
      STORAGE_ENCRYPTION_SECRET: 'storage-encryption-secret-for-standalone-server-mjs-020!!',
      SESSION_PUSH_TOKEN: pushToken,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrLog = '';
  child.stderr.on('data', chunk => {
    stderrLog += chunk.toString('utf8');
  });

  let mcpClient: Client | undefined;
  try {
    const startedInfo = await new Promise<{ baseUrl: string; port: number }>((resolve, reject) => {
      let stdoutBuf = '';
      const timer = setTimeout(
        () => reject(new Error(`Timed out starting server.mjs. stderr=${stderrLog}`)),
        15_000,
      );
      child.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`server.mjs exited prematurely (${code}): ${stderrLog}`));
      });
      child.stdout.on('data', chunk => {
        stdoutBuf += chunk.toString('utf8');
        const newlineIdx = stdoutBuf.indexOf('\n');
        if (newlineIdx !== -1) {
          clearTimeout(timer);
          try {
            const parsed = JSON.parse(stdoutBuf.slice(0, newlineIdx).trim());
            resolve({ baseUrl: parsed.baseUrl, port: parsed.port });
          } catch (err) {
            reject(err);
          }
        }
      });
    });

    // 1. Push verified session to standalone server via pushLocalSession
    const pushRes = await pushLocalSession({
      serverUrl: startedInfo.baseUrl,
      token: pushToken,
      stateFile: localStateFile,
      blackboardBaseUrl: fixture.baseUrl,
    });
    assert.equal(pushRes.ok, true);
    assert.equal(pushRes.remoteAuthenticated, true);
    assert.equal(pushRes.encrypted, true);

    // 2. Complete OAuth 2.1 DCR + PKCE S256 to obtain real Owner JWT
    const regRes = await fetch(`${startedInfo.baseUrl}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Alma Standalone Test',
        redirect_uris: ['http://127.0.0.1:23002/callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(regRes.status, 201);
    const regClient = await regRes.json();

    const pkce = createPkcePair();
    const authUrl = new URL('/authorize', startedInfo.baseUrl);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', regClient.client_id);
    authUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:23002/callback');
    authUrl.searchParams.set('code_challenge', pkce.challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    const hop1 = await fetch(authUrl.href, { redirect: 'manual' });
    const hop2 = await fetch(hop1.headers.get('location')!, { redirect: 'manual' });
    const hop3 = await fetch(hop2.headers.get('location')!, { redirect: 'manual' });
    const oauthCode = new URL(hop3.headers.get('location')!).searchParams.get('code')!;

    const tokRes = await fetch(`${startedInfo.baseUrl}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: regClient.client_id,
        code: oauthCode,
        code_verifier: pkce.verifier,
        redirect_uri: 'http://127.0.0.1:23002/callback',
      }).toString(),
    });
    assert.equal(tokRes.status, 200);
    const { access_token: accessToken } = await tokRes.json();
    assert.ok(accessToken);

    // 3. Connect MCP SDK Client via StreamableHTTPClientTransport to /mcp
    mcpClient = new Client({ name: 'bb-http-e2e-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(
      new URL('/mcp', startedInfo.baseUrl),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${accessToken}` },
        },
      },
    );
    await mcpClient.connect(transport);

    assert.equal(mcpClient.getServerVersion()?.version, '0.2.0');
    const httpTools = (await mcpClient.listTools()).tools.map(t => t.name).sort();
    assert.deepEqual(httpTools, EXPECTED_SERVER_TOOLS);

    // 4. get_announcement with omitted course_id auto-infers _18488_1 from _18488_1:_114458_1
    const annRes = await mcpClient.callTool({
      name: 'get_announcement',
      arguments: { announcement_id: '_18488_1:_114458_1' },
    });
    assert.ok(!annRes.isError, JSON.stringify(annRes.content));
    assert.equal(annRes.structuredContent, undefined);
    const annJson = JSON.parse((annRes.content as any[])[0].text);
    assert.equal(annJson.course.id, '_18488_1');
    assert.equal(annJson.announcement.id, '_18488_1:_114458_1');
    const pdfAttachmentRef = annJson.announcement.links.find((l: any) =>
      l.name.endsWith('.pdf'),
    )?.attachmentRef;
    const pngAttachmentRef = annJson.announcement.links.find((l: any) =>
      l.name.endsWith('.png'),
    )?.attachmentRef;
    assert.ok(pdfAttachmentRef);
    assert.ok(pngAttachmentRef);

    // 5. read_file_content on PDF returns paginated text without structuredContent duplication
    const pdfReadRes = await mcpClient.callTool({
      name: 'read_file_content',
      arguments: {
        attachment_ref: pdfAttachmentRef,
        page_start: 1,
        page_end: 2,
      },
    });
    assert.ok(!pdfReadRes.isError, JSON.stringify(pdfReadRes.content));
    assert.equal(pdfReadRes.structuredContent, undefined);
    const pdfBlocks = pdfReadRes.content as any[];
    assert.equal(pdfBlocks.length, 1);
    assert.equal(pdfBlocks[0].type, 'text');
    const pdfPayload = JSON.parse(pdfBlocks[0].text);
    assert.equal(pdfPayload.ok, true);
    assert.equal(pdfPayload.format, 'pdf');
    assert.equal(pdfPayload.totalPages, 3);
    assert.equal(pdfPayload.pages.length, 2);
    assert.equal(pdfPayload.hasMore, true);
    assert.equal(pdfPayload.nextPage, 3);
    assert.ok(pdfPayload.pages[0].text.includes('CIE6053 Architecture Lecture Notes'));
    assert.ok(pdfPayload.pages[1].text.includes('Systolic Array Dataflow Analysis'));

    // 6. read_file_content on PNG returns native MCP image content block & omits base64 from JSON text block
    const expectedPngBase64 = fixture.pngBuffer.toString('base64');
    const pngReadRes = await mcpClient.callTool({
      name: 'read_file_content',
      arguments: {
        attachment_ref: pngAttachmentRef,
      },
    });
    assert.ok(!pngReadRes.isError, JSON.stringify(pngReadRes.content));
    assert.equal(pngReadRes.structuredContent, undefined);
    const pngBlocks = pngReadRes.content as any[];
    assert.equal(pngBlocks.length, 2);
    assert.equal(pngBlocks[0].type, 'text');
    assert.ok(
      !pngBlocks[0].text.includes(expectedPngBase64),
      'JSON text block must NOT duplicate raw base64 image string',
    );
    const pngMetaPayload = JSON.parse(pngBlocks[0].text);
    assert.equal(pngMetaPayload.ok, true);
    assert.equal(pngMetaPayload.format, 'image');
    assert.equal(pngMetaPayload.mimeType, 'image/png');
    assert.equal(pngMetaPayload.sizeBytes, fixture.pngBuffer.length);
    assert.equal('base64' in pngMetaPayload, false);

    assert.equal(pngBlocks[1].type, 'image');
    assert.equal(pngBlocks[1].mimeType, 'image/png');
    assert.equal(pngBlocks[1].data, expectedPngBase64);

    // 7. list_grades end-to-end via MCP tool call
    const gradesRes = await mcpClient.callTool({
      name: 'list_grades',
      arguments: { course_id: 'CIE6053' },
    });
    assert.ok(!gradesRes.isError, JSON.stringify(gradesRes.content));
    assert.equal(gradesRes.structuredContent, undefined);
    const gradesPayload = JSON.parse((gradesRes.content as any[])[0].text);
    assert.equal(gradesPayload.course.id, '_18488_1');
    assert.equal(gradesPayload.items.length, 1);
    assert.equal(gradesPayload.items[0].id, '_114956_1');
    assert.equal(gradesPayload.items[0].score, 96.5);
    assert.equal(gradesPayload.items[0].pointsPossible, 100);
    assert.equal(gradesPayload.items[0].objectRef?.id, '_18488_1:_680004_1');
    assert.ok(gradesPayload.items[0].feedback.includes('Accurate systolic timing model.'));

    // 8. list_calendar end-to-end via MCP tool call
    const calRes = await mcpClient.callTool({
      name: 'list_calendar',
      arguments: {
        course_id: 'CIE6053',
        start_date: '2026-12-01T00:00:00Z',
        end_date: '2026-12-31T23:59:59Z',
        limit: 10,
      },
    });
    assert.ok(!calRes.isError, JSON.stringify(calRes.content));
    assert.equal(calRes.structuredContent, undefined);
    const calPayload = JSON.parse((calRes.content as any[])[0].text);
    assert.equal(calPayload.total, 1);
    assert.equal(calPayload.events[0].id, 'cal_ev_1');
    assert.equal(calPayload.events[0].courseId, '_18488_1');
    assert.equal(calPayload.events[0].title, 'HW1: Systolic Array Due');
  } finally {
    await mcpClient?.close().catch(() => {});
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise<void>(resolve => child.once('exit', () => resolve())),
        new Promise<void>(resolve => setTimeout(resolve, 3_000)),
      ]);
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
    await mockGh.close();
    await fixture.close();
  }
});
