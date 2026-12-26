import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-channel-readers-test-'));
process.env.BB_SYNC_HOME = path.join(temporary, 'state');

const store = await import('../src/store.js');
const parser = await import('../src/parse.js');
const api = await import('../src/api.js');
const announcements = await import('../src/announcements.js');
const announcementParser = await import('../src/announcement-parser.js');
const courseReaders = await import('../src/course-readers.js');
const courseParser = await import('../src/course-parser.js');
const grades = await import('../src/grades.js');
const calendar = await import('../src/calendar.js');
const remoteFiles = await import('../src/remote-files.js');
const downloads = await import('../src/download.js');
const { Blackboard } = await import('../src/blackboard.js');
const { LoginRequired } = await import('../src/types.js');

after(async () => {
  delete process.env.STORAGE_ENCRYPTION_SECRET;
  const resolved = path.resolve(temporary);
  assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep));
  await fs.rm(resolved, { recursive: true, force: true });
});

// ============================================================================
// In-Memory Binary Fixture Builders (PDF / DOCX / PPTX / ZIP)
// ============================================================================

interface ZipEntrySpec {
  path: string;
  data: Buffer | string;
}

function buildZipBuffer(items: ZipEntrySpec[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let localOffset = 0;

  for (const item of items) {
    const rawData = typeof item.data === 'string' ? Buffer.from(item.data, 'utf8') : item.data;
    const isDir = item.path.endsWith('/');
    const method = isDir ? 0 : 8;
    const compressed = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const crc = zlib.crc32(rawData) >>> 0;
    const nameBytes = Buffer.from(item.path, 'utf8');
    const flags = 0x0800;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);

    localChunks.push(localHeader, nameBytes, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt32LE(isDir ? 0x10 : 0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);

    centralChunks.push(centralHeader, nameBytes);
    localOffset += localHeader.length + nameBytes.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localOffset, 16);

  return Buffer.concat([...localChunks, centralDir, eocd]);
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

function buildDocxBuffer(heading: string, paragraph: string): Buffer {
  const documentXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
    `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${heading}</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>${paragraph}</w:t></w:r></w:p>` +
    `</w:body></w:document>`;
  return buildZipBuffer([{ path: 'word/document.xml', data: documentXml }]);
}

function buildPptxBuffer(slides: Array<{ text: string; notes?: string }>): Buffer {
  const entries: ZipEntrySpec[] = [
    {
      path: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    },
    {
      path: 'ppt/presentation.xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"></p:presentation>',
    },
  ];
  slides.forEach((slide, idx) => {
    const num = idx + 1;
    entries.push({
      path: `ppt/slides/slide${num}.xml`,
      data:
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
        `<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${slide.text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    });
    if (slide.notes) {
      entries.push({
        path: `ppt/notesSlides/notesSlide${num}.xml`,
        data:
          `<?xml version="1.0" encoding="UTF-8"?>` +
          `<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
          `<p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>` +
          `<p:txBody><a:p><a:r><a:t>${slide.notes}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
      });
    }
  });
  return buildZipBuffer(entries);
}

// ============================================================================
// 1. Unit Tests: Course Metadata (2610/2520/2430, instructors, role, available)
// ============================================================================

test('parseCourses extracts CUHKSZ 4-digit term codes (2610/2520/2430), instructors, role headings, and availability', () => {
  const base = 'https://bb.cuhk.edu.cn';
  const portalHtml = `
    <div id="_22_1termCourses_noterm">
      <h3>Courses where you are: Student</h3>
      <ul class="portletList-img courseListing coursefakeclass">
        <li>
          <a href="/webapps/blackboard/execute/launcher?type=Course&id=_18488_1&url=">CEC500026104660: CEC5000: Academic Ethics</a>
          <div class="courseInformation">
            <span class="courseRole">Instructor:&nbsp;</span>
            <span class="name">Prof. ZHANG San;&nbsp;</span>
            <span class="name">CHAN, Tai Man;&nbsp;</span>
          </div>
        </li>
        <li>
          <a href="/webapps/blackboard/execute/launcher?type=Course&id=_18491_1&url=">CIE601625201001: CIE6016: Advanced Signal Processing</a>
          <div class="courseInformation">
            <span class="courseRole">Instructor:</span>
            <span class="name">Dr. LI Si;</span>
          </div>
        </li>
      </ul>
      <h3>Courses where you are: Teaching Assistant</h3>
      <ul class="portletList-img courseListing coursefakeclass">
        <li class="unavailable">
          <a href="/webapps/blackboard/execute/launcher?type=Course&id=_18494_1&url=">CSC30022430PG: CSC3002: C++ Workshop (not currently available)</a>
        </li>
      </ul>
    </div>
  `;

  const courses = parser.parseCourses(portalHtml, base);
  assert.equal(courses.length, 3);

  assert.equal(courses[0].id, '_18488_1');
  assert.equal(courses[0].code, 'CEC5000');
  assert.equal(courses[0].name, 'CEC5000: Academic Ethics');
  assert.equal(courses[0].term, 'AY2026-27 Term 1');
  assert.deepEqual(courses[0].instructors, ['Prof. ZHANG San', 'CHAN, Tai Man']);
  assert.equal(courses[0].role, 'Student');
  assert.equal(courses[0].available, true);

  assert.equal(courses[1].code, 'CIE6016');
  assert.equal(courses[1].term, 'AY2025-26 Term 2');
  assert.deepEqual(courses[1].instructors, ['Dr. LI Si']);
  assert.equal(courses[1].role, 'Student');
  assert.equal(courses[1].available, true);

  assert.equal(courses[2].code, 'CSC3002');
  assert.equal(courses[2].name, 'CSC3002: C++ Workshop');
  assert.equal(courses[2].term, 'AY2024-25 Summer');
  assert.deepEqual(courses[2].instructors, []);
  assert.equal(courses[2].role, 'Teaching Assistant');
  assert.equal(courses[2].available, false);
});

// ============================================================================
// 2. Unit Tests: Content De-duplication (no :link fission), LTI, Rich pageText, Receipt Compatibility
// ============================================================================

test('parseContent merges interactive items without :link fission, detects nativeType & VeriGuide/Zoom LTI, preserves rich text, and maintains receipt compatibility', async () => {
  const base = 'https://bb.cuhk.edu.cn';
  const course = {
    id: '_18488_1',
    code: 'CIE6053',
    name: 'CIE6053: AI Chips',
    term: 'AY2026-27 Term 1',
    url: `${base}/webapps/blackboard/execute/launcher?type=Course&id=_18488_1&url=`,
  };
  const rootFolder = {
    id: '_18488_1:_10_1',
    courseId: course.id,
    name: 'Content',
    kind: 'folder' as const,
    url: `${base}/webapps/blackboard/content/listContent.jsp?course_id=_18488_1&content_id=_10_1`,
    path: ['Content'],
  };

  const listHtml = `
    <ul id="content_listContainer">
      <li id="contentListItem:_60_1">
        <img class="item_icon" src="/images/ci/sets/set01/assignment_on.gif" alt="Assignment">
        <h3><a href="/webapps/assignment/uploadAssignment?course_id=_18488_1&content_id=_60_1&group_id=&mode=view">HW1: Neural Accelerator</a></h3>
        <div class="details">
          <p>Submit according to the specification:</p>
          <ul>
            <li>Design RTL
              <ul><li>Verify timing closure</li></ul>
            </li>
            <li>Write report</li>
          </ul>
          <table>
            <tr><th>Part</th><th>Weight</th></tr>
            <tr><td>RTL</td><td>60%</td></tr>
          </table>
          <p>Architecture diagram: <img src="/bbcswebdav/courses/CIE6053/arch.png" alt="Systolic Array Diagram"></p>
          <a href="/bbcswebdav/pid-60-dt-content-rid-101_1/xid-101_1">HW1_Spec.pdf (512 KB)</a>
        </div>
      </li>
      <li id="contentListItem:_61_1">
        <img class="item_icon" src="/images/ci/sets/set01/veriguide.gif" alt="Veriguide Assignment">
        <h3><a href="/webapps/blackboard/content/contentWrapper.jsp?content_id=_61_1&displayName=VeriGuide+Final+Paper&course_id=_18488_1&navItem=content&href=%2Fwebapps%2Fblackboard%2Fexecute%2Fblti%2FlaunchPlacement%3Fblti_placement_id%3D_68_1%26course_id%3D_18488_1">Final Paper VeriGuide Submission</a></h3>
        <div class="details"><p>Check originality report via VeriGuide before deadline.</p></div>
      </li>
      <li id="contentListItem:_62_1">
        <img class="item_icon" src="/images/ci/sets/set01/blti.gif" alt="Zoom Meeting">
        <h3><a href="/webapps/blackboard/execute/blti/launchPlacement?blti_placement_id=_82_1&course_id=_18488_1&content_id=_62_1">Weekly Office Hours Zoom</a></h3>
      </li>
    </ul>
  `;

  const parsed = parser.parseContent(listHtml, rootFolder);
  assert.equal(parsed.recognized, true);
  // Zero :link duplicate nodes!
  assert.equal(parsed.resources.some(r => r.id.endsWith(':link')), false);

  const hwNode = parsed.resources.find(r => r.id === '_18488_1:_60_1')!;
  assert.ok(hwNode);
  assert.equal(hwNode.kind, 'page');
  assert.equal(hwNode.nativeType, 'Assignment');
  assert.equal(hwNode.attachments?.length, 2);
  assert.ok(hwNode.body!.includes('- Design RTL'));
  assert.ok(hwNode.body!.includes('  - Verify timing closure'));
  assert.ok(hwNode.body!.includes('Part | Weight'));
  assert.ok(hwNode.body!.includes('RTL | 60%'));
  assert.ok(hwNode.body!.includes('[图片: Systolic Array Diagram]'));

  const hwRef = api.resourceReference(hwNode, base, parsed.resources);
  assert.equal(hwRef.objectType, 'assignment');
  assert.equal(hwRef.objectRef?.type, 'assignment');
  assert.equal(hwRef.objectRef?.id, '_18488_1:_60_1');

  const veriguideNode = parsed.resources.find(r => r.id === '_18488_1:_61_1')!;
  assert.ok(veriguideNode);
  assert.equal(veriguideNode.kind, 'page');
  assert.equal(veriguideNode.nativeType, 'Veriguide Assignment');
  assert.equal(veriguideNode.lti?.provider, 'VeriGuide');
  assert.equal(veriguideNode.lti?.placementId, '_68_1');
  const vgRef = api.resourceReference(veriguideNode, base, parsed.resources);
  assert.equal(vgRef.objectType, 'lti');
  assert.equal(vgRef.objectRef?.type, 'lti');
  if (vgRef.objectRef?.type === 'lti') {
    assert.equal(vgRef.objectRef.provider, 'VeriGuide');
    assert.equal(vgRef.objectRef.interactiveOnly, true);
  }

  const zoomNode = parsed.resources.find(r => r.id === '_18488_1:_62_1')!;
  assert.ok(zoomNode);
  assert.equal(zoomNode.kind, 'unsupported');
  assert.equal(zoomNode.lti?.provider, 'Zoom');
  assert.equal(zoomNode.lti?.placementId, '_82_1');

  // Verify download.ts & receipt compatibility for merged node
  const dlRoot = path.join(temporary, 'receipt-compat-dl');
  await store.writeJson(path.join(store.getDataDir(), 'config.json'), {
    baseUrl: base,
    downloadRoot: dlRoot,
    courseDirectories: {},
    browserChannel: 'msedge',
  });
  const catalog = {
    course,
    resources: [rootFolder, hwNode],
    scannedAt: new Date().toISOString(),
    warnings: [],
  };
  const stubClient = { baseUrl: base, cookieHeader: async () => '' } as any;
  const firstDl = await downloads.downloadOne(stubClient, hwNode, catalog);
  assert.equal(firstDl.status, 'downloaded');
  assert.ok(firstDl.file!.endsWith('.txt'));
  const secondDl = await downloads.downloadOne(stubClient, hwNode, catalog);
  assert.equal(secondDl.status, 'unchanged');

  const courseDir = path.resolve(await downloads.courseDirectory(course));
  const receiptPath = path.join(
    store.getDataDir(),
    'receipts',
    `${store.key(courseDir + hwNode.id)}.json`,
  );
  const receipt = await store.readJson<any>(receiptPath, undefined);
  assert.ok(receipt);
  assert.equal(receipt.resourceId, '_18488_1:_60_1');
});

// ============================================================================
// 3. Unit Tests: listCourseEntries Tools & Menu/Module Mapping + parseAssignment Grading/Rubric/Attempts
// ============================================================================

test('parseCourseEntries maps Announcements, My Grades, Calendar, and annotates Tools secondary hub', () => {
  const base = 'https://bb.cuhk.edu.cn';
  const course = {
    id: '_18488_1',
    code: 'CIE6053',
    name: 'CIE6053: AI Chips',
    url: `${base}/webapps/blackboard/execute/launcher?type=Course&id=_18488_1&url=`,
  };
  const html = `
    <ul id="courseMenuPalette_contents">
      <li id="paletteItem:_201_1"><a href="/webapps/blackboard/content/listContent.jsp?course_id=_18488_1&content_id=_10_1">Content</a></li>
      <li id="paletteItem:_202_1"><a href="/webapps/blackboard/execute/announcement?method=search&context=course_entry&course_id=_18488_1&viewChoice=2">Announcements</a></li>
      <li id="paletteItem:_203_1"><a href="/webapps/bb-mygrades-BBLEARN/myGrades?course_id=_18488_1&stream_name=mygrades&is_stream=false">My Grades</a></li>
      <li id="paletteItem:_204_1"><a href="/webapps/calendar/viewCourse?course_id=_18488_1">Calendar</a></li>
      <li id="paletteItem:_205_1"><a href="/webapps/blackboard/content/launchLink.jsp?course_id=_18488_1&tool_id=_9_1&tool_type=TOOL">Tools</a></li>
      <li id="paletteItem:_206_1"><a href="/webapps/blackboard/content/launchLink.jsp?course_id=_18488_1&tool_id=_146_1&tool_type=TOOL">Discussions</a></li>
    </ul>
    <div id="module:_1_1"><h2>My Announcements</h2></div>
    <div id="module:_58_1"><h2>To Do</h2></div>
    <div id="module:_90_1"><h2>My Grades</h2></div>
    <div id="module:_91_1"><h2>Course Calendar</h2></div>
  `;

  const parsed = courseParser.parseCourseEntries(html, course);
  assert.equal(parsed.complete, true);

  const byTitle = new Map(parsed.entries.map((e: any) => [e.title, e]));
  assert.equal(byTitle.get('Content')!.support, 'read');
  assert.equal(byTitle.get('Content')!.readTool, 'list_resources');

  assert.equal(byTitle.get('Announcements')!.support, 'read');
  assert.equal(byTitle.get('Announcements')!.readTool, 'list_announcements');

  assert.equal(byTitle.get('My Grades')!.support, 'read');
  assert.equal(byTitle.get('My Grades')!.readTool, 'list_grades');

  assert.equal(byTitle.get('Calendar')!.support, 'read');
  assert.equal(byTitle.get('Calendar')!.readTool, 'list_calendar');

  const toolsHub = byTitle.get('Tools')!;
  assert.equal(toolsHub.support, 'entry_only');
  assert.deepEqual(toolsHub.availableReadTools, ['list_grades', 'list_calendar']);
  assert.equal(toolsHub.subTools.length, 2);

  assert.equal(byTitle.get('Discussions')!.support, 'entry_only');
  assert.equal(byTitle.get('Discussions')!.readTool, null);

  assert.deepEqual(
    parsed.modules.map((m: any) => [m.id, m.readTool, m.support]),
    [
      ['_1_1', 'list_announcements', 'read'],
      ['_58_1', 'list_todo', 'read'],
      ['_90_1', 'list_grades', 'read'],
      ['_91_1', 'list_calendar', 'read'],
    ],
  );
});

test('parseAssignment extracts actual #aggregateGrade score, grading status, instructor feedback, student comments, Rubric rows, and multiple attempts', () => {
  const base = 'https://bb.cuhk.edu.cn';
  const sourceUrl = `${base}/webapps/assignment/uploadAssignment?course_id=_18488_1&content_id=_60_1&group_id=&mode=view`;
  const gradedHtml = `
    <h1 id="pageTitleText">Review Submission History: HW1: Neural Accelerator</h1>
    <div id="inlineGrader">
      <div id="instructionId"><p>Implement systolic array MAC unit.</p></div>
      <div id="assignmentInfo">
        <h3>Name</h3><p>HW1: Neural Accelerator</p>
        <h3>Due Date</h3><p>Nov 15, 2026 11:59 PM</p>
        <h3>Assignment Files</h3>
        <ul><li><a href="/bbcswebdav/pid-60-dt-content-rid-101_1/xid-101_1">HW1_Spec.pdf</a></li></ul>
      </div>
      <div id="gradingPanel">
        <span class="gradeStatus">Graded</span>
        <input id="aggregateGrade" type="text" value="94.5" readonly>
        <span id="aggregateGrade_pointsPossible">/100</span>
        <div id="currentAttempt_feedback">
          <div class="vtbegenerated"><p>Clean timing closure on 500 MHz target. Deducted 5.5 pts on power report.</p></div>
        </div>
        <table class="rubricGradingTable">
          <thead><tr><th>Criteria</th><th>Novice</th><th>Proficient</th><th>Exemplary</th></tr></thead>
          <tbody>
            <tr>
              <th class="rubricRowHeader"><span class="criterionTitle">RTL Correctness</span></th>
              <td>20 pts</td>
              <td>40 pts</td>
              <td class="selectedCell"><span class="levelTitle">Exemplary</span><span class="rubricPoints">60 / 60 pts</span><div class="criterionFeedback">All testbenches pass.</div></td>
            </tr>
            <tr>
              <th class="rubricRowHeader"><span class="criterionTitle">Power &amp; Area Analysis</span></th>
              <td>10 pts</td>
              <td class="selectedCell"><span class="levelTitle">Proficient</span><span class="rubricPoints">34.5 / 40 pts</span><div class="criterionFeedback">Missing clock-gating comparison.</div></td>
              <td>40 pts</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div id="currentAttempt_label" data-attempt-id="_902_1"><span class="dateStamp">Nov 14, 2026 10:20 PM</span></div>
      <div id="currentAttempt_comments"><div class="vtbegenerated"><p>Resubmitted with updated synthesis log in v2.</p></div></div>
      <ul id="attemptList">
        <li data-attempt-id="_901_1"><a href="?attempt_id=_901_1">Attempt 1</a><span class="dateStamp">Nov 12, 2026 8:00 PM</span><span class="attemptGrade">85.0</span></li>
        <li data-attempt-id="_902_1" class="active"><a href="?attempt_id=_902_1">Attempt 2</a><span class="dateStamp">Nov 14, 2026 10:20 PM</span><span class="attemptGrade">94.5</span></li>
      </ul>
      <ul id="currentAttempt_submissionList">
        <li>
          <a class="attachment" href="#">accelerator_v2.zip</a>
          <a class="dwnldBtn" href="/webapps/assignment/download?course_id=_18488_1&attempt_id=_902_1&file_id=_950_1&fileName=accelerator_v2.zip">Download</a>
        </li>
      </ul>
    </div>
  `;

  const parsed = courseParser.parseAssignment(gradedHtml, sourceUrl, '_18488_1');
  assert.equal(parsed.complete, true);
  assert.equal(parsed.view, 'submission_history');
  assert.equal(parsed.dueAt, '2026-11-15T23:59:00+08:00');
  assert.equal(parsed.score, 94.5);
  assert.equal(parsed.scoreRaw, '94.5');
  assert.equal(parsed.pointsPossible, 100);
  assert.equal(parsed.gradingStatus, 'Graded');
  assert.equal(parsed.submission.status, 'Graded');
  assert.ok(parsed.feedback?.includes('Clean timing closure on 500 MHz target.'));
  assert.ok(parsed.studentComments?.includes('Resubmitted with updated synthesis log in v2.'));
  assert.equal(parsed.submission.comments, parsed.studentComments);

  assert.equal(parsed.rubric.length, 2);
  assert.deepEqual(parsed.rubric[0], {
    criterion: 'RTL Correctness',
    level: 'Exemplary',
    points: '60 / 60 pts',
    feedback: 'All testbenches pass.',
  });
  assert.deepEqual(parsed.rubric[1], {
    criterion: 'Power & Area Analysis',
    level: 'Proficient',
    points: '34.5 / 40 pts',
    feedback: 'Missing clock-gating comparison.',
  });

  assert.equal(parsed.attempts.length, 2);
  assert.equal(parsed.attempts[0].attemptId, '_901_1');
  assert.equal(parsed.attempts[0].isCurrent, false);
  assert.equal(parsed.attempts[0].score, '85.0');
  assert.equal(parsed.attempts[1].attemptId, '_902_1');
  assert.equal(parsed.attempts[1].isCurrent, true);
  assert.equal(parsed.attempts[1].score, '94.5');
});

// ============================================================================
// 4. End-to-End Local HTTP Integration: Cache Reuse, getResource Probe, Announcements,
//    To Do Pagination, Assignments, My Grades, Calendar, and readRemoteFileContent
// ============================================================================

test('full HTTP integration: 5-min course cache reuse, getResource default & xid probe, getAnnouncement early stop + attachmentRef, listGrades group-work native mapping, listCalendar, and readRemoteFileContent (PDF/DOCX/PPTX/ZIP + HEAD size guard + ETag LRU cache)', async () => {
  const integrationHome = path.join(temporary, 'integration-state');
  const userDownloadRoot = path.join(temporary, 'user-course-downloads');
  process.env.BB_SYNC_HOME = integrationHome;
  store.getDataDir();

  const pdfDoc = buildPdfBuffer([
    'Page 1: CIE6053 Course Syllabus and Grading Policy',
    'Page 2: Memory Hierarchy and Systolic Arrays',
    'Page 3: Quantization and Sparsity Acceleration',
    'Page 4: Final Project Guidelines',
  ]);
  const docxDoc = buildDocxBuffer('Lab 2 Report Template', 'Include synthesis area and power breakdown.');
  const pptxDoc = buildPptxBuffer([
    { text: 'Slide 1: Roofline Model Overview', notes: 'Emphasize operational intensity.' },
    { text: 'Slide 2: Memory Bandwidth Bottleneck' },
  ]);
  const zipDoc = buildZipBuffer([
    { path: 'lab1/README.md', data: '# Lab 1 Instructions\nRun `make sim` to verify.' },
    { path: 'lab1/config.json', data: '{"clockMhz": 500}' },
  ]);

  let portalHits = 0;
  let contentScanHits = 0;
  let announcementPage1Hits = 0;
  let announcementPage2Hits = 0;
  let pdfGetHits = 0;
  let pdfHeadHits = 0;
  let hugeZipHeadHits = 0;
  let hugeZipGetHits = 0;
  let restColumnsEnabled = true;
  let forceExpired = false;
  let pdfEtag = '"pdf-etag-v1"';

  const server = http.createServer(async (req, res) => {
    const hostUrl = `http://${req.headers.host}`;
    const u = new URL(req.url!, hostUrl);

    if (forceExpired) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body><input type="password" name="password"></body></html>');
      return;
    }

    // Portal courses endpoint
    if (u.pathname.startsWith('/webapps/portal/')) {
      portalHits++;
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
              <a href="/webapps/blackboard/execute/launcher?type=Course&id=_18491_1&url=">CEC500026104660: CEC5000: Academic Ethics</a>
              <div class="courseInformation"><span class="courseRole">Instructor:</span><span class="name">Prof. CHEN;</span></div>
            </li>
          </ul>
        </div>
      `);
      return;
    }

    // Course home launcher
    if (u.pathname === '/webapps/blackboard/execute/launcher') {
      const cid = u.searchParams.get('id') || '_18488_1';
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': `JSESSIONID=jsess-${cid}; Path=/webapps/blackboard`,
      });
      res.end(`
        <a href="/webapps/login/?action=logout">Logout</a>
        <ul id="courseMenuPalette_contents">
          <li id="paletteItem:_301_1"><a href="/webapps/blackboard/content/listContent.jsp?course_id=${cid}&content_id=_10_1">Content</a></li>
          <li id="paletteItem:_302_1"><a href="/webapps/blackboard/content/launchLink.jsp?course_id=${cid}&tool_id=_9_1">Tools</a></li>
        </ul>
        <div id="module:_1_1"><h2>My Announcements</h2></div>
        <div id="module:_58_1"><h2>To Do</h2><div id="todoModule"></div></div>
        <script src="/javascript/dwr/engine.js"></script>
      `);
      return;
    }

    // Content folder listing
    if (u.pathname === '/webapps/blackboard/content/listContent.jsp') {
      contentScanHits++;
      const cid = u.searchParams.get('course_id') || '_18488_1';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`
        <a href="/webapps/login/?action=logout">Logout</a>
        <ul id="content_listContainer">
          <li id="contentListItem:_101_1">
            <img class="item_icon" alt="File" src="/images/ci/file.gif">
            <h3><a href="/bbcswebdav/pid-101-dt-content-rid-501_1/xid-501_1">01 - Syllabus</a></h3>
          </li>
          <li id="contentListItem:_102_1">
            <img class="item_icon" alt="File" src="/images/ci/file.gif">
            <h3><a href="/bbcswebdav/pid-102-dt-content-rid-502_1/xid-502_1">STM32 X-CUBE-AI SDK</a></h3>
          </li>
          <li id="contentListItem:_103_1">
            <img class="item_icon" alt="Item" src="/images/ci/item.gif">
            <h3>Lab 2 Package &amp; Slides</h3>
            <div class="details">
              <p>Download both files below:</p>
              <a href="/bbcswebdav/pid-103-dt-content-rid-503_1/xid-503_1">Report Template</a>
              <a href="/bbcswebdav/pid-103-dt-content-rid-504_1/xid-504_1">Lecture Slides</a>
            </div>
          </li>
          <li id="contentListItem:_104_1">
            <img class="item_icon" alt="Item" src="/images/ci/item.gif">
            <h3>Lab 1 Starter Archive</h3>
            <div class="details">
              <p>Single archive attached:</p>
              <a href="/bbcswebdav/pid-104-dt-content-rid-505_1/xid-505_1">Starter ZIP</a>
            </div>
          </li>
          <li id="contentListItem:_680004_1">
            <img class="item_icon" alt="Assignment" src="/images/ci/assign.gif">
            <h3><a href="/webapps/assignment/uploadAssignment?course_id=${cid}&content_id=_680004_1&group_id=&mode=view">12.15 PPT collection Team14 to Team26</a></h3>
            <div class="details"><p>One representative per team uploads slides.</p></div>
          </li>
        </ul>
      `);
      return;
    }

    // Announcements with 2 pages (Page 1 has _114458_1 + attachment; Page 2 has _114459_1)
    if (u.pathname === '/webapps/blackboard/execute/announcement') {
      const cid = u.searchParams.get('course_id') || '_18488_1';
      const isPage2 = u.searchParams.get('startIndex') === '1';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (!isPage2) {
        announcementPage1Hits++;
        const nextHref = `${announcementParser.announcementUrl(hostUrl, cid)}&startIndex=1`;
        res.end(`
          <a href="/webapps/login/?action=logout">Logout</a>
          <ul id="announcementList">
            <li id="_114458_1">
              <h3 class="item">Midterm Review &amp; Syllabus Update</h3>
              <div class="details">
                <p><span>Posted on: Wednesday, November 4, 2026 10:00:00 AM CST</span></p>
                <div class="vtbegenerated">
                  <p>Please check the updated syllabus attachment.</p>
                  <a href="/bbcswebdav/pid-101-dt-content-rid-501_1/xid-501_1">Updated_Syllabus.pdf</a>
                </div>
              </div>
              <div class="announcementInfo"><p><span>Posted by:</span> Prof. WANG</p></div>
            </li>
          </ul>
          <a rel="next" href="${nextHref}">Next</a>
        `);
      } else {
        announcementPage2Hits++;
        res.end(`
          <a href="/webapps/login/?action=logout">Logout</a>
          <ul id="announcementList">
            <li id="_114459_1">
              <h3 class="item">Welcome to CIE6053</h3>
              <div class="details">
                <p><span>Posted on: Tuesday, September 8, 2026 9:00:00 AM CST</span></p>
                <div class="vtbegenerated"><p>First lecture in TB103.</p></div>
              </div>
              <div class="announcementInfo"><p><span>Posted by:</span> Prof. WANG</p></div>
            </li>
          </ul>
        `);
      }
      return;
    }

    // DWR To Do
    if (u.pathname === '/javascript/dwr/engine.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end('dwr.engine._origScriptSessionId="dwr_tok_1";');
      return;
    }
    if (u.pathname.endsWith('NautilusViewService.getViewInfo.dwr')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      // Return 3 events intentionally out of chronological order + 1 null dueDate, including Team presentation _114956_1 OVERDUE
      res.end(`throw 'allowScriptTagRemoting is false.';
var s0=[];var s1={};var s2={};var s3={};s0[0]=s1;s0[1]=s2;s0[2]=s3;
s1.title="Final Demo";s1.courseId=18488;s1.courseContentId=null;s1.sourceId="_115000_1";s1.sourceType="GB";s1.eventType="DUE";s1.recipientType="RECEIVER";s1.seen=false;s1.dueDate=null;
s2.title="HW2";s2.courseId=18488;s2.courseContentId=680099;s2.sourceId="_114999_1";s2.sourceType="AS";s2.eventType="DUE";s2.recipientType="RECEIVER";s2.seen=false;s2.dueDate=new Date(1798000000000);
s3.title="12.15 PPT collection Team14 to Team26";s3.courseId=18488;s3.courseContentId=680004;s3.sourceId="_114956_1";s3.sourceType="AS";s3.eventType="OVERDUE";s3.recipientType="RECEIVER";s3.seen=true;s3.dueDate=new Date(1797300000000);
dwr.engine._remoteHandleCallback('0','0',{notifications:s0,errorMessage:null});`);
      return;
    }

    // Assignment View ( tested on CEC5000 _18491_1 WITHOUT prior list_resources scan to verify standalone attachmentRef!)
    if (u.pathname === '/webapps/assignment/uploadAssignment') {
      const cid = u.searchParams.get('course_id');
      const contentId = u.searchParams.get('content_id');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`
        <a href="/webapps/login/?action=logout">Logout</a>
        <h1 id="pageTitleText">Upload Assignment: Essay Assignment (${cid}:${contentId})</h1>
        <div id="stepcontent1">
          <li id="metadata">
            <div class="metaSection"><div class="metaLabel">Due Date</div><div class="metaField">Friday, December 18, 2026<span>11:59 PM</span></div></div>
            <div class="metaSection"><div class="metaLabel">Points Possible</div><div class="metaField">20</div></div>
          </li>
          <li id="instructions">
            <div class="field">
              <div class="vtbegenerated"><p>Read the attached DOCX template carefully.</p></div>
              <a href="/bbcswebdav/pid-103-dt-content-rid-503_1/xid-503_1">Essay_Template.docx</a>
            </div>
          </li>
        </div>
      `);
      return;
    }

    // My Grades HTML + REST Gradebook Columns
    if (u.pathname === '/webapps/bb-mygrades-BBLEARN/myGrades') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`
        <a href="/webapps/login/?action=logout">Logout</a>
        <div id="grades_wrapper">
          <div id="_114956_1" class="sortable_item_row graded_item_row row">
            <div class="cell gradable">
              <a href="#" onclick="mygrades.loadContentFrame('/webapps/assignment/uploadAssignment?action=showHistory&course_id=_18488_1&outcome_definition_id=_114956_1')">12.15 PPT collection Team14 to Team26</a>
              <div class="dueDate">Due: Dec 15, 2026 11:59 PM</div>
              <div class="itemCat">Category: Assignment</div>
            </div>
            <div class="cell activity">
              <span class="lastActivityDate">Dec 16, 2026 2:30 PM</span>
              <span class="activityType">Graded</span>
            </div>
            <div class="cell grade">
              <span class="grade">19.00</span>
              <span class="pointsPossible">/20</span>
            </div>
          </div>
          <div id="comment__114956_1"><div class="vtbegenerated"><p>Well-structured team presentation slides.</p></div></div>

          <div id="_114980_1" class="sortable_item_row graded_item_row row">
            <div class="cell gradable">
              01 - Syllabus
              <div class="itemCat">Category: Test</div>
            </div>
            <div class="cell activity">
              <span class="lastActivityDate">Nov 10, 2026 5:00 PM</span>
              <span class="activityType">Graded</span>
            </div>
            <div class="cell grade">
              <span class="grade">88.0</span>
              <span class="pointsPossible">/100</span>
            </div>
          </div>

          <div id="_114999_1" class="sortable_item_row upcoming_item_row row">
            <div class="cell gradable">
              HW2
              <div class="dueDate">Due: Dec 23, 2026 11:59 PM</div>
              <div class="itemCat">Category: Assignment</div>
            </div>
            <div class="cell activity"><span class="activityType">Upcoming</span></div>
            <div class="cell grade"><span class="grade">-</span><span class="pointsPossible">/50</span></div>
          </div>
        </div>
      `);
      return;
    }

    if (u.pathname === '/learn/api/public/v2/courses/_18488_1/gradebook/columns') {
      if (!restColumnsEnabled) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 403, message: 'Forbidden' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          results: [
            {
              id: '_114956_1',
              name: '12.15 PPT collection Team14 to Team26',
              contentId: '_680004_1',
              score: { possible: 20 },
            },
            {
              // Offline manual Midterm test deliberately named identically to Content _101_1 ("01 - Syllabus")
              // WITHOUT contentId, proving listGrades NEVER matches objectRef by title similarity!
              id: '_114980_1',
              name: '01 - Syllabus',
              score: { possible: 100 },
            },
            {
              id: '_114999_1',
              name: 'HW2',
              contentId: '_680099_1',
              score: { possible: 50 },
            },
          ],
        }),
      );
      return;
    }

    // Calendar native JSON endpoint
    if (u.pathname === '/webapps/calendar/calendarData/selectedCalendarEvents') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify([
          {
            id: 'ev-2',
            itemSourceId: '_114999_1',
            itemSourceType: 'blackboard.platform.gradebook2.GradableItem',
            calendarId: 'CIE605326104808',
            calendarName: 'CIE605326104808: CIE6053: AI Chips',
            title: 'HW2 Due',
            startDate: '2026-12-23T15:59:00.000Z',
            endDate: '2026-12-23T15:59:00.000Z',
            eventType: 'Assignment',
            location: null,
          },
          {
            id: 'ev-1',
            itemSourceId: '_114956_1',
            calendarId: '_18488_1',
            calendarName: 'CIE6053: AI Chips',
            title: 'Team Presentation Slides',
            startDate: '2026-12-15T15:59:00.000Z',
            endDate: '2026-12-15T15:59:00.000Z',
            eventType: 'Assignment',
            location: 'TB103',
          },
          {
            id: 'ev-3',
            itemSourceId: '_220001_1',
            calendarId: '_18491_1',
            calendarName: 'CEC5000: Academic Ethics',
            title: 'Ethics Reflection Essay',
            startDate: '2026-12-18T15:59:00.000Z',
            endDate: '2026-12-18T15:59:00.000Z',
            eventType: 'Assignment',
            location: null,
          },
        ]),
      );
      return;
    }

    // WebDAV xid -> 302 redirects to decoded filenames + HEAD/GET file endpoints
    if (u.pathname === '/bbcswebdav/pid-101-dt-content-rid-501_1/xid-501_1') {
      res.writeHead(302, {
        location: '/bbcswebdav/courses/CIE6053/Course%20Outline%20(2026).pdf',
      });
      res.end();
      return;
    }
    if (u.pathname === '/bbcswebdav/courses/CIE6053/Course%20Outline%20(2026).pdf') {
      if (req.method === 'HEAD') {
        pdfHeadHits++;
        res.writeHead(200, {
          'content-type': 'application/pdf',
          'content-length': String(pdfDoc.length),
          etag: pdfEtag,
          'last-modified': 'Wed, 04 Nov 2026 10:00:00 GMT',
        });
        res.end();
        return;
      }
      if (req.headers['if-none-match'] === pdfEtag) {
        res.writeHead(304, { etag: pdfEtag });
        res.end();
        return;
      }
      pdfGetHits++;
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-length': String(pdfDoc.length),
        etag: pdfEtag,
        'last-modified': 'Wed, 04 Nov 2026 10:00:00 GMT',
      });
      res.end(pdfDoc);
      return;
    }

    // 608 MB huge ZIP (must be blocked at HEAD pre-flight with ZERO GET requests!)
    if (u.pathname === '/bbcswebdav/pid-102-dt-content-rid-502_1/xid-502_1') {
      res.writeHead(302, {
        location: '/bbcswebdav/courses/CIE6053/x-cube-ai-windows_v8.1.0.zip',
      });
      res.end();
      return;
    }
    if (u.pathname === '/bbcswebdav/courses/CIE6053/x-cube-ai-windows_v8.1.0.zip') {
      if (req.method === 'HEAD') {
        hugeZipHeadHits++;
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-length': String(608 * 1024 * 1024),
          etag: '"huge-zip-v1"',
        });
        res.end();
        return;
      }
      hugeZipGetHits++;
      res.writeHead(500);
      res.end('MUST NEVER DOWNLOAD 608MB BODY');
      return;
    }

    // DOCX xid
    if (u.pathname === '/bbcswebdav/pid-103-dt-content-rid-503_1/xid-503_1') {
      res.writeHead(302, {
        location: '/bbcswebdav/courses/CIE6053/Lab2_Report_Template.docx',
      });
      res.end();
      return;
    }
    if (u.pathname === '/bbcswebdav/courses/CIE6053/Lab2_Report_Template.docx') {
      res.writeHead(200, {
        'content-type':
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'content-length': String(docxDoc.length),
        etag: '"docx-v1"',
      });
      res.end(req.method === 'HEAD' ? undefined : docxDoc);
      return;
    }

    // PPTX xid
    if (u.pathname === '/bbcswebdav/pid-103-dt-content-rid-504_1/xid-504_1') {
      res.writeHead(302, {
        location: '/bbcswebdav/courses/CIE6053/Lec03_Roofline.pptx',
      });
      res.end();
      return;
    }
    if (u.pathname === '/bbcswebdav/courses/CIE6053/Lec03_Roofline.pptx') {
      res.writeHead(200, {
        'content-type':
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'content-length': String(pptxDoc.length),
        etag: '"pptx-v1"',
      });
      res.end(req.method === 'HEAD' ? undefined : pptxDoc);
      return;
    }

    // ZIP xid
    if (u.pathname === '/bbcswebdav/pid-104-dt-content-rid-505_1/xid-505_1') {
      res.writeHead(302, {
        location: '/bbcswebdav/courses/CIE6053/Lab1_Starter.zip',
      });
      res.end();
      return;
    }
    if (u.pathname === '/bbcswebdav/courses/CIE6053/Lab1_Starter.zip') {
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(zipDoc.length),
        etag: '"zip-v1"',
      });
      res.end(req.method === 'HEAD' ? undefined : zipDoc);
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  await store.writeJson(path.join(integrationHome, 'config.json'), {
    baseUrl,
    downloadRoot: userDownloadRoot,
    courseDirectories: {},
    browserChannel: 'msedge',
  });
  await store.writeJson(path.join(integrationHome, 'storage-state.json'), {
    cookies: [
      {
        name: 's_session_id',
        value: 'live-bb-session',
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

  try {
    // (A) Initial listCourses populates courses.json (portalHits = 1)
    const courseList = await api.listCourses(true);
    assert.equal(courseList.courses.length, 2);
    assert.equal((courseList.courses[0] as any).term, 'AY2026-27 Term 1');
    assert.deepEqual((courseList.courses[0] as any).instructors, ['Prof. WANG']);
    assert.equal(portalHits, 1);

    // (B) Subsequent single-course readers reuse 5-min courses.json cache (portalHits stays 1!)
    const entries = await courseReaders.listCourseEntries('CIE6053');
    assert.equal(entries.complete, true);
    assert.equal(portalHits, 1, 'listCourseEntries must reuse fresh courses.json');
    const toolsEntry = entries.entries.find((e: any) => e.title === 'Tools');
    assert.deepEqual(toolsEntry.availableReadTools, ['list_grades', 'list_calendar']);

    // (C) getAnnouncement stops pagination immediately on Page 1 hit + issues attachmentRef
    const annDetail = await announcements.getAnnouncement('CIE6053', '_114458_1');
    assert.equal(annDetail.complete, true);
    assert.equal(announcementPage1Hits, 1);
    assert.equal(announcementPage2Hits, 0, 'getAnnouncement must stop immediately after finding target ID on page 1');
    assert.equal(portalHits, 1, 'getAnnouncement must reuse fresh courses.json');
    const annAttachment = annDetail.announcement.links.find(l => l.kind === 'attachment')!;
    assert.ok(annAttachment.attachmentRef?.startsWith('att1.'));

    // (D) getAssignment on CEC5000 WITHOUT running list_resources first still provides valid attachmentRef!
    const assignDetail = await courseReaders.getAssignment('CEC5000', '_77001_1');
    assert.equal(assignDetail.complete, true);
    assert.equal(portalHits, 1, 'getAssignment must reuse fresh courses.json');
    assert.equal(assignDetail.assignment.links[0].resourceId, null);
    assert.ok(assignDetail.assignment.links[0].attachmentRef?.startsWith('att1.'));

    // Read DOCX directly via getAssignment's attachmentRef!
    const docxRead = await remoteFiles.readRemoteFileContent({
      attachmentRef: assignDetail.assignment.links[0].attachmentRef,
    });
    assert.equal(docxRead.ok, true);
    if (docxRead.ok && docxRead.format === 'docx') {
      assert.equal(docxRead.metadata.resolvedFileName, 'Lab2_Report_Template.docx');
      assert.ok(docxRead.text.includes('Lab 2 Report Template'));
      assert.ok(docxRead.text.includes('synthesis area and power breakdown'));
    } else {
      assert.fail('Expected DOCX extraction');
    }

    // (E) getResource default refresh=false: auto-scans once when uncached, then zero rescans on repeat calls + optional probeFileUrl
    assert.equal(contentScanHits, 0);
    const firstGetRes = await api.getResource('CIE6053', '_18488_1:_101_1');
    assert.equal(firstGetRes.cached, false);
    assert.equal(contentScanHits, 1);
    assert.equal(portalHits, 1);

    // Calling getResource(courseId, resourceId) with default refresh=false must NOT rescan!
    const cachedGetRes = await api.getResource('CIE6053', '_18488_1:_101_1');
    assert.equal(cachedGetRes.cached, true);
    assert.equal(contentScanHits, 1, 'getResource default refresh=false must not rescan cached catalog');

    // Calling getResource with { probe: true } resolves extensionless xid-501_1 via 302 + HEAD!
    const probedGetRes = await api.getResource('CIE6053', '_18488_1:_101_1', false, { probe: true });
    assert.equal(probedGetRes.cached, true);
    assert.equal(contentScanHits, 1);
    assert.equal(probedGetRes.resource.resolvedFileName, 'Course Outline (2026).pdf');
    assert.equal(probedGetRes.resource.mimeType, 'application/pdf');
    assert.equal(probedGetRes.resource.sizeBytes, pdfDoc.length);

    // (F) listTodo pagination envelope & ascending dueAt sort (nulls last) + My Grades native resolution of group work
    const todoPage1 = await courseReaders.listTodo('CIE6053', 0, 2);
    assert.equal(todoPage1.total, 3);
    assert.equal(todoPage1.nextOffset, 2);
    assert.equal(todoPage1.items.length, 2);
    // Earliest dueAt (_114956_1: 1797300000000) comes before _114999_1 (1798000000000)
    assert.equal(todoPage1.items[0].sourceId, '_114956_1');
    assert.equal(todoPage1.items[0].eventType, 'OVERDUE');
    assert.equal(todoPage1.items[1].sourceId, '_114999_1');

    const todoPage2 = await courseReaders.listTodo('CIE6053', 2, 2);
    assert.equal(todoPage2.nextOffset, null);
    assert.equal(todoPage2.items.length, 1);
    assert.equal(todoPage2.items[0].sourceId, '_115000_1');
    assert.equal(todoPage2.items[0].dueAt, null, 'null dueAt must sort last');

    // (G) listGrades resolves team presentation (_114956_1) as Graded 19/20 with native contentId -> objectRef,
    //     and does NOT false-match offline Midterm ("01 - Syllabus") by title similarity!
    const gradeReport = await grades.listGrades('CIE6053');
    assert.equal(gradeReport.complete, true);
    assert.equal(gradeReport.gradebookColumnsSource, 'html+rest');
    assert.equal(portalHits, 1, 'listGrades must reuse fresh courses.json');
    assert.equal(gradeReport.items.length, 3);

    const teamGrade = gradeReport.items.find(g => g.id === '_114956_1')!;
    assert.equal(teamGrade.id, todoPage1.items[0].sourceId);
    assert.equal(teamGrade.status, 'Graded');
    assert.equal(teamGrade.score, 19);
    assert.equal(teamGrade.pointsPossible, 20);
    assert.equal(teamGrade.gradedAt, '2026-12-16T14:30:00+08:00');
    assert.ok(teamGrade.feedback?.includes('Well-structured team presentation slides.'));
    assert.equal(teamGrade.contentId, '_680004_1');
    assert.equal(teamGrade.objectRef?.id, '_18488_1:_680004_1');
    assert.equal(teamGrade.objectRef?.readTool, 'get_assignment');

    const offlineExam = gradeReport.items.find(g => g.id === '_114980_1')!;
    assert.equal(offlineExam.title, '01 - Syllabus');
    assert.equal(offlineExam.contentId, null);
    assert.equal(
      offlineExam.objectRef,
      null,
      'Offline gradebook column without native contentId must never guess objectRef by title',
    );

    // Graceful degradation when REST /gradebook/columns returns 403
    restColumnsEnabled = false;
    const htmlOnlyGrades = await grades.listGrades('CIE6053');
    assert.equal(htmlOnlyGrades.complete, true);
    assert.equal(htmlOnlyGrades.gradebookColumnsSource, 'html_only');
    assert.equal(htmlOnlyGrades.items.length, 3);
    restColumnsEnabled = true;

    // (H) listCalendar native JSON parsing, ascending sort, course code filtering, and max span limit
    const allCal = await calendar.listCalendar({
      start: '2026-12-01T00:00:00Z',
      end: '2026-12-31T23:59:59Z',
    });
    assert.equal(allCal.complete, true);
    assert.equal(allCal.total, 3);
    assert.deepEqual(
      allCal.events.map(e => e.id),
      ['ev-1', 'ev-3', 'ev-2'],
      'Calendar events must be sorted ascending by startDate',
    );
    assert.equal(allCal.events[0].location, 'TB103');
    assert.equal(allCal.events[0].itemSourceId, '_114956_1');

    const filteredCal = await calendar.listCalendar({
      start: '2026-12-01T00:00:00Z',
      end: '2026-12-31T23:59:59Z',
      courseId: 'CIE6053',
      limit: 1,
    });
    assert.equal(filteredCal.total, 2);
    assert.equal(filteredCal.events.length, 1);
    assert.equal(filteredCal.nextOffset, 1);
    assert.equal(filteredCal.events[0].id, 'ev-1');

    await assert.rejects(
      calendar.listCalendar({
        start: '2025-01-01T00:00:00Z',
        end: '2027-01-01T00:00:00Z',
      }),
      /366/,
    );

    // (I) readRemoteFileContent: Forged / SSRF / Execution URL interception
    const validRef = annAttachment.attachmentRef!;
    const tamperedRef = validRef.slice(0, -4) + (validRef.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await assert.rejects(
      remoteFiles.readRemoteFileContent({ attachmentRef: tamperedRef }),
      /签名校验失败|无效/,
    );
    await assert.rejects(
      remoteFiles.signAttachmentRef(
        `${baseUrl}/webapps/assignment/uploadAssignment?course_id=_18488_1&content_id=_60_1&mode=view`,
        baseUrl,
      ),
      /白名单/,
    );
    await assert.rejects(
      remoteFiles.signAttachmentRef(
        `${baseUrl}/webapps/assessment/take/takeTest.jsp?course_id=_18488_1`,
        baseUrl,
      ),
      /白名单/,
    );
    await assert.rejects(
      remoteFiles.signAttachmentRef('https://evil.example/bbcswebdav/steal.pdf', baseUrl),
      /白名单/,
    );

    // (J) readRemoteFileContent: 608 MB ZIP blocked via 302 + HEAD pre-flight with ZERO GET body download!
    const hugeZipRes = await remoteFiles.readRemoteFileContent({
      courseId: 'CIE6053',
      resourceId: '_18488_1:_102_1',
    });
    assert.equal(hugeZipRes.ok, false);
    assert.equal('exceededLimit' in hugeZipRes && hugeZipRes.exceededLimit, true);
    if (!hugeZipRes.ok && 'exceededLimit' in hugeZipRes && hugeZipRes.exceededLimit) {
      assert.equal(hugeZipRes.errorCode, 'FILE_TOO_LARGE');
      assert.equal(hugeZipRes.metadata.resolvedFileName, 'x-cube-ai-windows_v8.1.0.zip');
      assert.equal(hugeZipRes.sizeBytes, 608 * 1024 * 1024);
    }
    assert.equal(hugeZipHeadHits, 1);
    assert.equal(hugeZipGetHits, 0, 'Oversized 608MB file must NEVER trigger GET body download');

    // (K) readRemoteFileContent: PDF pagination + ETag ephemeral-cache hit without re-downloading + zero writes to user course dir!
    pdfGetHits = 0;
    const pdfPage1 = await remoteFiles.readRemoteFileContent({
      courseId: 'CIE6053',
      resourceId: '_18488_1:_101_1',
      pageStart: 1,
      pageEnd: 2,
    });
    assert.equal(pdfPage1.ok, true);
    assert.equal(pdfGetHits, 1);
    if (pdfPage1.ok && pdfPage1.format === 'pdf') {
      assert.equal(pdfPage1.cacheHit, false);
      assert.equal(pdfPage1.totalPages, 4);
      assert.equal(pdfPage1.pages.length, 2);
      assert.equal(pdfPage1.nextPage, 3);
      assert.ok(pdfPage1.pages[0].text.includes('CIE6053 Course Syllabus'));
    } else {
      assert.fail('Expected PDF page 1..2');
    }

    // Turn to pages 3..4 -> ETag matches ephemeral-cache, zero additional GET body downloads!
    const pdfPage2 = await remoteFiles.readRemoteFileContent({
      attachmentRef: validRef,
      pageStart: 3,
      pageEnd: 4,
    });
    assert.equal(pdfPage2.ok, true);
    assert.equal(pdfGetHits, 1, 'Second page turn with unchanged ETag must hit ephemeral-cache without re-downloading');
    if (pdfPage2.ok && pdfPage2.format === 'pdf') {
      assert.equal(pdfPage2.cacheHit, true);
      assert.equal(pdfPage2.pages.length, 2);
      assert.equal(pdfPage2.hasMore, false);
      assert.ok(pdfPage2.pages[0].text.includes('Quantization and Sparsity'));
    } else {
      assert.fail('Expected PDF page 3..4');
    }

    // When remote ETag rotates, cache refreshes cleanly
    pdfEtag = '"pdf-etag-v2"';
    const pdfReloaded = await remoteFiles.readRemoteFileContent({
      attachmentRef: validRef,
      pageStart: 1,
      pageEnd: 1,
    });
    assert.equal(pdfReloaded.ok, true);
    assert.equal(pdfGetHits, 2);
    if (pdfReloaded.ok) {
      assert.equal(pdfReloaded.cacheHit, false);
    }

    // (L) Multi-attachment page selection guide -> PPTX extraction via attachmentIndex: 1
    const multiGuide = await remoteFiles.readRemoteFileContent({
      courseId: 'CIE6053',
      resourceId: '_18488_1:_103_1',
    });
    assert.equal(multiGuide.ok, false);
    assert.equal('requiresSelection' in multiGuide && multiGuide.requiresSelection, true);
    if (!multiGuide.ok && 'requiresSelection' in multiGuide) {
      assert.equal(multiGuide.attachmentCount, 2);
      assert.ok(multiGuide.attachments[1].attachmentRef?.startsWith('att1.'));
    }

    const pptxRead = await remoteFiles.readRemoteFileContent({
      courseId: 'CIE6053',
      resourceId: '_18488_1:_103_1',
      attachmentIndex: 1,
    });
    assert.equal(pptxRead.ok, true);
    if (pptxRead.ok && pptxRead.format === 'pptx') {
      assert.equal(pptxRead.totalSlides, 2);
      assert.ok(pptxRead.slides[0].text.includes('Roofline Model Overview'));
      assert.ok(pptxRead.slides[0].notes.includes('operational intensity'));
    } else {
      assert.fail('Expected PPTX extraction');
    }

    // (M) Single-attachment page auto-selects its single ZIP file + archiveEntry inner extraction + LRU cache cap
    const zipListing = await remoteFiles.readRemoteFileContent({
      courseId: 'CIE6053',
      resourceId: '_18488_1:_104_1',
      maxCacheBytes: zipDoc.length + 32,
    });
    assert.equal(zipListing.ok, true);
    if (zipListing.ok && zipListing.format === 'zip') {
      assert.equal(zipListing.totalEntries, 2);
      assert.ok(zipListing.entries.some(e => e.path === 'lab1/README.md'));
    } else {
      assert.fail('Expected ZIP directory listing');
    }

    const zipInner = await remoteFiles.readRemoteFileContent({
      courseId: 'CIE6053',
      resourceId: '_18488_1:_104_1',
      archiveEntry: 'lab1/README.md',
      maxCacheBytes: zipDoc.length + 32,
    });
    assert.equal(zipInner.ok, true);
    if (zipInner.ok && zipInner.format === 'text') {
      assert.equal(zipInner.cacheHit, true);
      assert.ok(zipInner.text.includes('Run `make sim` to verify.'));
    } else {
      assert.fail('Expected inner ZIP entry text extraction');
    }

    // Verify LRU eviction respected maxCacheBytes and NEVER touched userDownloadRoot!
    const cacheDir = path.join(integrationHome, 'ephemeral-cache');
    const cacheFiles = await fs.readdir(cacheDir);
    const binSizes = await Promise.all(
      cacheFiles
        .filter(f => f.endsWith('.bin'))
        .map(async f => (await fs.stat(path.join(cacheDir, f))).size),
    );
    const totalCachedBytes = binSizes.reduce((a, b) => a + b, 0);
    assert.ok(
      totalCachedBytes <= zipDoc.length + 32,
      `Expected LRU cache bytes (${totalCachedBytes}) <= cap (${zipDoc.length + 32})`,
    );
    assert.equal(
      await fs.stat(userDownloadRoot).catch(() => null),
      null,
      'readRemoteFileContent must never create or pollute user course download directories',
    );

    // (N) Unknown course triggers exactly 1 live portal refresh fallback before reporting not found
    const beforeMissHits = portalHits;
    await assert.rejects(grades.listGrades('NONEXIST9999'), /找不到课程/);
    assert.equal(portalHits, beforeMissHits + 1);

    // (O) LoginRequired propagates upward across listTodo, listGrades, listCalendar, and announcements
    forceExpired = true;
    await assert.rejects(courseReaders.listTodo('CIE6053'), LoginRequired);
    await assert.rejects(grades.listGrades('CIE6053'), LoginRequired);
    await assert.rejects(calendar.listCalendar({ courseId: 'CIE6053' }), LoginRequired);
    await assert.rejects(announcements.getAnnouncement('CIE6053', '_114458_1'), LoginRequired);
  } finally {
    await Blackboard.open()
      .then(b => b.close())
      .catch(() => {});
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

// ============================================================================
// 5. Security & Boundary Regressions: configureDownloads Secret Redaction,
//    No-Config Read-Only Isolation, Hop-by-Hop Redirect Blocking, Chunked PNG
//    Mid-Stream Cutoff, WebDAV Keyword Path Allowlist, and Cold-Start Calendar
// ============================================================================

test('security regressions: configureDownloads redacts attachmentSecret, no-config read-only calls do not create config.json, 302->takeTest gets 0 hits, chunked oversized PNG aborts mid-stream without caching, WebDAV login/execute filenames allowed, and cold-start listCalendar resolves courseId', async () => {
  // 1. No-config directory: signing/verifying attachmentRef must NOT create config.json on disk
  const noCfgHome = path.join(temporary, 'no-config-readonly-home');
  await fs.mkdir(noCfgHome, { recursive: true });
  process.env.BB_SYNC_HOME = noCfgHome;
  delete process.env.STORAGE_ENCRYPTION_SECRET;
  store.getDataDir();

  const sampleBase = 'https://bb.cuhk.edu.cn';
  // Static WebDAV paths containing "login" / "execute" and submission download with "login_test.py" must be ALLOWED
  const loginFolderUrl = `${sampleBase}/bbcswebdav/courses/CSC3002/login/spec.pdf`;
  const executeFolderUrl = `${sampleBase}/bbcswebdav/courses/CIE6053/execute/lab.pdf`;
  const submitDownloadUrl = `${sampleBase}/webapps/assignment/download?course_id=_18488_1&attempt_id=_90_1&file_id=_91_1&fileName=login_uploadAssignment_test.py`;
  const mutatedDownloadUrl = `${sampleBase}/webapps/assignment/download?course_id=_18488_1&file_id=_91_1&action=delete`;
  const unknownParamDownloadUrl = `${sampleBase}/webapps/assignment/download?course_id=_18488_1&file_id=_91_1&evil=1`;

  assert.equal(remoteFiles.isAllowedAttachmentUrl(loginFolderUrl, sampleBase), true);
  assert.equal(remoteFiles.isAllowedAttachmentUrl(executeFolderUrl, sampleBase), true);
  assert.equal(remoteFiles.isAllowedAttachmentUrl(submitDownloadUrl, sampleBase), true);
  assert.equal(remoteFiles.isAllowedAttachmentUrl(mutatedDownloadUrl, sampleBase), false);
  assert.equal(remoteFiles.isAllowedAttachmentUrl(unknownParamDownloadUrl, sampleBase), false);

  const memTok = await remoteFiles.signAttachmentRef(loginFolderUrl, sampleBase, {
    courseId: '_18488_1',
    fileName: 'spec.pdf',
  });
  const verifiedMem = await remoteFiles.verifyAttachmentRef(memTok, sampleBase);
  assert.equal(verifiedMem.url, loginFolderUrl);
  assert.equal(
    await fs.stat(path.join(noCfgHome, 'config.json')).catch(() => null),
    null,
    'Read-only attachmentRef generation must NOT create config.json when absent',
  );
  const persistedSecretFile = await store.readJson<Record<string, unknown>>(
    path.join(noCfgHome, 'attachment-secret.json'),
    {},
  );
  assert.equal(typeof persistedSecretFile.secret, 'string');
  assert.equal((persistedSecretFile.secret as string).length, 64);

  // Even when a legacy config.json on disk contains attachmentSecret, configureDownloads()
  // MUST NEVER expose attachmentSecret in its returned public Config, while existing tokens remain valid!
  const dlDir = path.join(temporary, 'redacted-dl-root');
  await store.writeJson(path.join(noCfgHome, 'config.json'), {
    baseUrl: sampleBase,
    downloadRoot: dlDir,
    courseDirectories: {},
    browserChannel: 'msedge',
    attachmentSecret: persistedSecretFile.secret,
  });
  const firstPublicCfg = await api.configureDownloads(dlDir);
  assert.equal('attachmentSecret' in (firstPublicCfg as any), false);

  const persistedVerify = await remoteFiles.verifyAttachmentRef(memTok, sampleBase);
  assert.equal(persistedVerify.url, loginFolderUrl);
  const rawOnDisk = await store.readJson<Record<string, unknown>>(
    path.join(noCfgHome, 'config.json'),
    {},
  );
  assert.equal(rawOnDisk.attachmentSecret, persistedSecretFile.secret);

  // Calling configureDownloads() again must preserve disk fields while stripping attachmentSecret from return value!
  const secondPublicCfg = await api.configureDownloads(
    undefined,
    '_18488_1',
    path.join(dlDir, 'CIE6053'),
  );
  assert.equal('attachmentSecret' in (secondPublicCfg as any), false);
  assert.equal(
    JSON.stringify(secondPublicCfg).includes(persistedSecretFile.secret as string),
    false,
    'configureDownloads() return value must never leak attachmentSecret',
  );
  const rawAfterUpdate = await store.readJson<Record<string, unknown>>(
    path.join(noCfgHome, 'config.json'),
    {},
  );
  assert.equal(rawAfterUpdate.attachmentSecret, persistedSecretFile.secret);

  // 2. Live HTTP server for:
  //    - 302 redirect from /bbcswebdav/xid-to-taketest -> /webapps/assessment/take/takeTest.jsp (MUST get 0 hits!)
  //    - Chunked PNG without Content-Length exceeding maxImageBytes (64 KiB) cut mid-stream without writing ephemeral-cache
  //    - Cold-start listCalendar without pre-existing courses.json resolving external calendarId -> native courseId
  let takeTestHits = 0;
  let bltiHits = 0;
  let pngChunksWritten = 0;
  const pngMagicHeader = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);

  const secServer = http.createServer(async (req, res) => {
    const u = new URL(req.url!, `http://${req.headers.host}`);

    if (u.pathname.startsWith('/webapps/portal/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`
        <a href="/webapps/login/?action=logout">Logout</a>
        <a href="/webapps/blackboard/execute/launcher?type=Course&id=_18488_1&url=">CIE605326104808: CIE6053: AI Chips</a>
      `);
      return;
    }

    if (u.pathname === '/webapps/assignment/uploadAssignment') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`
        <a href="/webapps/login/?action=logout">Logout</a>
        <h1 id="pageTitleText">Upload Assignment: Security Check</h1>
        <div id="stepcontent1">
          <li id="instructions"><div class="field">
            <p>Check attachment</p>
            <a href="/bbcswebdav/courses/CIE6053/login/spec.pdf">Spec.pdf</a>
          </div></li>
        </div>
      `);
      return;
    }

    if (u.pathname === '/webapps/calendar/calendarData/selectedCalendarEvents') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify([
          {
            id: 'cold-cal-1',
            itemSourceId: '_114956_1',
            calendarId: 'CIE605326104808',
            calendarName: 'CIE605326104808: CIE6053: AI Chips',
            title: 'Cold Start Mapped Event',
            startDate: '2026-12-20T08:00:00.000Z',
            endDate: '2026-12-20T09:00:00.000Z',
            eventType: 'Course',
            location: 'RA201',
          },
        ]),
      );
      return;
    }

    if (u.pathname === '/bbcswebdav/xid-redirect-taketest') {
      res.writeHead(302, {
        location: '/webapps/assessment/take/takeTest.jsp?course_id=_18488_1&content_id=_99_1',
      });
      res.end();
      return;
    }
    if (u.pathname.startsWith('/webapps/assessment/take/takeTest.jsp')) {
      takeTestHits++;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('SIDE EFFECT EXECUTED');
      return;
    }

    if (u.pathname === '/bbcswebdav/xid-redirect-blti') {
      res.writeHead(302, {
        location: '/webapps/blackboard/execute/blti/launchPlacement?blti_placement_id=_68_1',
      });
      res.end();
      return;
    }
    if (u.pathname.startsWith('/webapps/blackboard/execute/blti/')) {
      bltiHits++;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('BLTI EXECUTED');
      return;
    }

    // Chunked oversized PNG stream: HEAD omits Content-Length; GET streams 32 chunks x 16 KiB (512 KiB)
    // With maxImageBytes = 48 KiB (and default maxDocumentBytes = 40 MiB), stream MUST abort right after > 48 KiB!
    if (u.pathname === '/bbcswebdav/xid-chunked-oversized-png') {
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          etag: '"chunked-png-etag"',
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'transfer-encoding': 'chunked',
        etag: '"chunked-png-etag"',
      });
      let aborted = false;
      req.on('close', () => {
        aborted = true;
      });
      const payloadChunk = Buffer.alloc(16 * 1024, 0xaa);
      pngMagicHeader.copy(payloadChunk, 0);

      for (let i = 0; i < 32; i++) {
        if (aborted || res.destroyed) {
          break;
        }
        pngChunksWritten++;
        res.write(i === 0 ? payloadChunk : Buffer.alloc(16 * 1024, 0xbb));
        await new Promise(r => setTimeout(r, 15));
      }
      if (!res.destroyed) {
        res.end();
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => secServer.listen(0, '127.0.0.1', resolve));
  const secBase = `http://127.0.0.1:${(secServer.address() as any).port}`;

  const coldHome = path.join(temporary, 'cold-start-sec-home');
  process.env.BB_SYNC_HOME = coldHome;
  store.getDataDir();
  await store.writeJson(path.join(coldHome, 'config.json'), {
    baseUrl: secBase,
    downloadRoot: path.join(temporary, 'cold-dl'),
    courseDirectories: {},
    browserChannel: 'msedge',
  });
  await store.writeJson(path.join(coldHome, 'storage-state.json'), {
    cookies: [
      {
        name: 's_session_id',
        value: 'sec-session',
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

  try {
    // Cold-start listCalendar (no courses.json on disk yet!) resolves external CIE605326104808 -> _18488_1
    assert.equal(await fs.stat(path.join(coldHome, 'courses.json')).catch(() => null), null);
    const coldCal = await calendar.listCalendar({
      start: '2026-12-01T00:00:00Z',
      end: '2026-12-31T23:59:59Z',
    });
    assert.equal(coldCal.events.length, 1);
    assert.equal(coldCal.events[0].courseId, '_18488_1');

    // getAssignment + configureDownloads() integration: secret persisted on disk, zero leakage in return object
    const secAssign = await courseReaders.getAssignment('CIE6053', '_88_1');
    assert.ok(secAssign.assignment.links[0].attachmentRef?.startsWith('att1.'));
    const pubCfg = await api.configureDownloads();
    assert.deepEqual(Object.keys(pubCfg).sort(), [
      'baseUrl',
      'browserChannel',
      'courseDirectories',
      'downloadRoot',
    ]);
    assert.equal('attachmentSecret' in (pubCfg as any), false);

    // Same-origin 302 -> takeTest and 302 -> blti MUST be blocked BEFORE requesting the redirect target (0 hits!)
    const redirectTakeTestRef = await remoteFiles.signAttachmentRef(
      `${secBase}/bbcswebdav/xid-redirect-taketest`,
      secBase,
    );
    await assert.rejects(
      remoteFiles.readRemoteFileContent({ attachmentRef: redirectTakeTestRef }),
      /白名单|阻断/,
    );
    assert.equal(takeTestHits, 0, 'takeTest redirect target must receive ZERO HTTP requests');

    const redirectBltiRef = await remoteFiles.signAttachmentRef(
      `${secBase}/bbcswebdav/xid-redirect-blti`,
      secBase,
    );
    await assert.rejects(
      remoteFiles.readRemoteFileContent({ attachmentRef: redirectBltiRef }),
      /白名单|阻断/,
    );
    assert.equal(bltiHits, 0, 'BLTI redirect target must receive ZERO HTTP requests');

    // Chunked oversized PNG without Content-Length + extensionless xid + application/octet-stream:
    // Magic bytes identify PNG in chunk 1, tighten cap to maxImageBytes (48 KiB), abort mid-stream, and write ZERO cache files!
    const chunkedPngRef = await remoteFiles.signAttachmentRef(
      `${secBase}/bbcswebdav/xid-chunked-oversized-png`,
      secBase,
    );
    const pngLimitResult = await remoteFiles.readRemoteFileContent({
      attachmentRef: chunkedPngRef,
      maxImageBytes: 48 * 1024,
      maxDocumentBytes: 40 * 1024 * 1024,
    });
    assert.equal(pngLimitResult.ok, false);
    assert.equal('exceededLimit' in pngLimitResult && pngLimitResult.exceededLimit, true);
    if (!pngLimitResult.ok && 'exceededLimit' in pngLimitResult) {
      assert.equal(pngLimitResult.errorCode, 'FILE_TOO_LARGE');
      assert.equal(pngLimitResult.detectedFormat, 'image');
      assert.equal(pngLimitResult.limitBytes, 48 * 1024);
    }
    assert.ok(
      pngChunksWritten < 16,
      `Expected chunked PNG stream to abort well before all 32 chunks (actual chunks written: ${pngChunksWritten})`,
    );

    const coldCacheDir = path.join(coldHome, 'ephemeral-cache');
    const cachedBins = (await fs.readdir(coldCacheDir).catch(() => [] as string[])).filter(f =>
      f.endsWith('.bin'),
    );
    assert.equal(
      cachedBins.length,
      0,
      'Oversized chunked PNG must NEVER be written into ephemeral-cache',
    );
  } finally {
    secServer.closeAllConnections();
    await new Promise<void>(resolve => secServer.close(() => resolve()));
  }

  // 3. My Grades unlinked Upcoming row with bare-digit id="114955" and .cell.gradable > .activityType due text
  const upcomingCourse = {
    id: '_18488_1',
    code: 'CIE6053',
    name: 'CIE6053: AI Chips',
    url: 'https://bb.cuhk.edu.cn/webapps/blackboard/execute/launcher?type=Course&id=_18488_1&url=',
  };
  const upcomingGradesHtml = `
    <div id="grades_wrapper">
      <div class="sortable_item_row upcoming_item_row row" id="114955">
        <div class="cell gradable">
          12.10
          <div class="activityType">Due: Dec 9, 2026</div>
          <div class="itemCat">Category: Assignment</div>
        </div>
        <div class="cell activity">
          <span class="activityType">Upcoming</span>
        </div>
        <div class="cell grade">
          <span class="grade">-</span>
          <span class="pointsPossible">/10</span>
        </div>
      </div>
    </div>
  `;
  const restCols = new Map([
    [
      '_114955_1',
      {
        id: '_114955_1',
        name: '12.10',
        contentId: '_691700_1',
        pointsPossible: 10,
        dueAt: '2026-12-09T15:59:00.000Z',
      },
    ],
  ]);
  const parsedUpcoming = grades.parseGrades(
    upcomingGradesHtml,
    upcomingCourse,
    'https://bb.cuhk.edu.cn',
    { restColumns: restCols },
  );
  assert.equal(parsedUpcoming.complete, true);
  assert.equal(parsedUpcoming.items.length, 1);
  assert.equal(parsedUpcoming.items[0].id, '_114955_1');
  assert.equal(parsedUpcoming.items[0].gradebookColumnId, '_114955_1');
  assert.equal(parsedUpcoming.items[0].title, '12.10');
  assert.equal(parsedUpcoming.items[0].dueAtRaw, 'Dec 9, 2026');
  assert.equal(parsedUpcoming.items[0].dueAt, '2026-12-09T15:59:00.000Z');
  assert.equal(parsedUpcoming.items[0].contentId, '_691700_1');
  assert.equal(parsedUpcoming.items[0].status, 'Upcoming');
  assert.equal(parsedUpcoming.items[0].objectRef?.id, '_18488_1:_691700_1');
});
