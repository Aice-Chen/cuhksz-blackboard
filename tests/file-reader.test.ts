import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { build as esbuild } from 'esbuild';

const execFileAsync = promisify(execFile);
import {
  DEFAULT_MAX_ARCHIVE_ENTRY_BYTES,
  DEFAULT_MAX_DOCUMENT_BYTES,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_OOXML_SINGLE_XML_BYTES,
  DEFAULT_MAX_OOXML_TOTAL_UNCOMPRESSED_BYTES,
  MAX_PAGE_WINDOW,
  FileReaderError,
  checkFileSizeLimit,
  detectFileFormat,
  extractFileContent,
  extractFileFromPath,
} from '../src/file-reader.js';

// ============================================================================
// Deterministic In-Memory Fixture Builders (PDF / PKZIP / OOXML / PNG)
// ============================================================================

interface SyntheticZipItem {
  path: string;
  data: Buffer | string;
  method?: 0 | 8;
  useDataDescriptor?: boolean;
  overrideCentralUncompressedSize?: number;
}

function buildZipBuffer(items: SyntheticZipItem[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let localOffset = 0;

  for (const item of items) {
    const rawData = typeof item.data === 'string' ? Buffer.from(item.data, 'utf8') : item.data;
    const isDir = item.path.endsWith('/');
    const method = isDir ? 0 : (item.method ?? 8);
    const compressed = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const crc = zlib.crc32(rawData) >>> 0;
    const nameBytes = Buffer.from(item.path, 'utf8');
    const useDD = Boolean(item.useDataDescriptor && !isDir);
    const flags = 0x0800 | (useDD ? 0x0008 : 0); // UTF-8 filename flag + optional Data Descriptor

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(useDD ? 0 : crc, 14);
    localHeader.writeUInt32LE(useDD ? 0 : compressed.length, 18);
    localHeader.writeUInt32LE(useDD ? 0 : rawData.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const ddChunk = useDD ? Buffer.alloc(16) : Buffer.alloc(0);
    if (useDD) {
      ddChunk.writeUInt32LE(0x08074b50, 0);
      ddChunk.writeUInt32LE(crc, 4);
      ddChunk.writeUInt32LE(compressed.length, 8);
      ddChunk.writeUInt32LE(rawData.length, 12);
    }

    localChunks.push(localHeader, nameBytes, compressed, ddChunk);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(item.overrideCentralUncompressedSize ?? rawData.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(isDir ? 0x10 : 0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);

    centralChunks.push(centralHeader, nameBytes);
    localOffset += localHeader.length + nameBytes.length + compressed.length + ddChunk.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function escapePdfLiteral(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildPdfBuffer(pages: string[]): Buffer {
  // Object 1: Catalog, Object 2: Pages, Object 3: Font
  // For page i (0..N-1): Page object = 4 + 2*i, Content stream object = 5 + 2*i
  const objects = new Map<number, string>();
  const pageRefs: string[] = [];

  objects.set(1, '<< /Type /Catalog /Pages 2 0 R >>');
  objects.set(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  pages.forEach((pageText, idx) => {
    const pageObjId = 4 + idx * 2;
    const contentObjId = 5 + idx * 2;
    pageRefs.push(`${pageObjId} 0 R`);

    let streamBody = '';
    if (pageText.trim().length > 0) {
      const lines = pageText.split('\n');
      const ops = ['BT', '/F1 12 Tf', '40 750 Td'];
      lines.forEach((line, lineIdx) => {
        if (lineIdx > 0) ops.push('0 -18 Td');
        ops.push(`(${escapePdfLiteral(line)}) Tj`);
      });
      ops.push('ET');
      streamBody = ops.join('\n');
    } else {
      // Simulated scanned/blank page with vector rectangle and zero text layer
      streamBody = '40 40 200 100 re S';
    }

    const streamBytes = Buffer.byteLength(streamBody, 'latin1');
    objects.set(
      pageObjId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentObjId} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
    );
    objects.set(contentObjId, `<< /Length ${streamBytes} >>\nstream\n${streamBody}\nendstream`);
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
  out += `xref\n0 ${maxObjId + 1}\n`;
  out += '0000000000 65535 f \n';
  for (let id = 1; id <= maxObjId; id++) {
    out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${maxObjId + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildPptxBuffer(
  slides: Array<{
    rawNum: number;
    paragraphs: string[];
    notes?: string;
    notesFileIndex?: number;
  }>,
): Buffer {
  const entries: SyntheticZipItem[] = [
    {
      path: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    },
    {
      path: 'ppt/presentation.xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"></p:presentation>',
    },
  ];

  for (const s of slides) {
    const pXml = s.paragraphs
      .map((p) => `<a:p><a:r><a:t>${escapeXml(p)}</a:t></a:r></a:p>`)
      .join('');
    entries.push({
      path: `ppt/slides/slide${s.rawNum}.xml`,
      useDataDescriptor: true,
      data:
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
        `<p:cSld><p:spTree><p:sp><p:txBody>${pXml}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    });

    if (s.notes !== undefined) {
      const notesIdx = s.notesFileIndex ?? s.rawNum;
      if (notesIdx !== s.rawNum) {
        entries.push({
          path: `ppt/slides/_rels/slide${s.rawNum}.xml.rels`,
          data:
            `<?xml version="1.0" encoding="UTF-8"?>` +
            `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
            `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${notesIdx}.xml"/>` +
            `</Relationships>`,
        });
      }
      entries.push({
        path: `ppt/notesSlides/notesSlide${notesIdx}.xml`,
        data:
          `<?xml version="1.0" encoding="UTF-8"?>` +
          `<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
          `<p:cSld><p:spTree>` +
          `<p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${escapeXml(s.notes)}</a:t></a:r></a:p></p:txBody></p:sp>` +
          `<p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${s.rawNum}</a:t></a:r></a:p></p:txBody></p:sp>` +
          `</p:spTree></p:cSld></p:notes>`,
      });
    }
  }

  return buildZipBuffer(entries);
}

function buildDocxBuffer(): Buffer {
  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:style w:type="paragraph" w:styleId="CustomH1"><w:name w:val="heading 1"/></w:style>` +
    `<w:style w:type="paragraph" w:styleId="CustomH2"><w:name w:val="标题 2"/></w:style>` +
    `</w:styles>`;

  const documentXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
    `<w:p><w:pPr><w:pStyle w:val="CustomH1"/></w:pPr><w:r><w:t>CIE6053 课程大纲</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>本课程介绍</w:t></w:r><w:r><w:t xml:space="preserve"> AI 芯片架构与设计流程。</w:t></w:r><w:del><w:r><w:delText>旧版已删除内容</w:delText></w:r></w:del></w:p>` +
    `<w:p><w:pPr><w:pStyle w:val="CustomH2"/></w:pPr><w:r><w:t>评分标准</w:t></w:r></w:p>` +
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>平时作业</w:t></w:r></w:p>` +
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>实验报告提交要求</w:t></w:r></w:p>` +
    `<w:tbl>` +
    `<w:tr><w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>占比 | 说明</w:t></w:r></w:p></w:tc></w:tr>` +
    `<w:tr><w:tc><w:p><w:r><w:t>Labs</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>40%</w:t></w:r></w:p></w:tc></w:tr>` +
    `<w:tr><w:tc><w:p><w:r><w:t>Final</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>60%</w:t></w:r></w:p></w:tc></w:tr>` +
    `</w:tbl>` +
    `</w:body></w:document>`;

  return buildZipBuffer([
    { path: 'word/styles.xml', data: stylesXml },
    { path: 'word/document.xml', data: documentXml, useDataDescriptor: true },
  ]);
}

function buildXlsxBuffer(): Buffer {
  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>` +
    `<sheet name="成绩单" sheetId="1" r:id="rId1"/>` +
    `<sheet name="统计汇总" sheetId="2" r:id="rId2"/>` +
    `</sheets></workbook>`;

  const relsXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `</Relationships>`;

  const sharedStringsXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3">` +
    `<si><t>姓名</t></si>` +
    `<si><r><t>总评</t></r><r><t>分数</t></r><rPh sb="0" eb="2"><t>ZONGPING</t></rPh></si>` +
    `<si><t>张三</t></si>` +
    `</sst>`;

  // Note: rId1 ("成绩单") maps to sheet2.xml to verify _rels resolution!
  // Sparse columns: A1="姓名", C1="总评分数" (B1 omitted!), A2="张三", B2=inlineStr "CIE", C2=96.5, D2=boolean 1, plus empty formatted cell XFD2.
  const sheet2Xml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
    `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>` +
    `<row r="2">` +
    `<c r="A2" t="s"><v>2</v></c>` +
    `<c r="B2" t="inlineStr"><is><t>CIE6053</t></is></c>` +
    `<c r="C2"><v>96.5</v></c>` +
    `<c r="D2" t="b"><v>1</v></c>` +
    `<c r="XFD2" s="1"/>` +
    `</row>` +
    `</sheetData></worksheet>`;

  const sheet1Xml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
    `<row r="1"><c r="A1" t="inlineStr"><is><t>Average</t></is></c><c r="B1"><f>AVERAGE(成绩单!C2:C10)</f><v>91.25</v></c></row>` +
    `</sheetData></worksheet>`;

  return buildZipBuffer([
    { path: 'xl/workbook.xml', data: workbookXml },
    { path: 'xl/_rels/workbook.xml.rels', data: relsXml },
    { path: 'xl/sharedStrings.xml', data: sharedStringsXml },
    { path: 'xl/worksheets/sheet1.xml', data: sheet1Xml },
    { path: 'xl/worksheets/sheet2.xml', data: sheet2Xml },
  ]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(zlib.crc32(typeAndData) >>> 0, 0);
  return Buffer.concat([lenBuf, typeAndData, crcBuf]);
}

function buildPngBuffer(): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0); // width = 2
  ihdr.writeUInt32BE(2, 4); // height = 2
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rawScanlines = Buffer.from([
    0, 255, 0, 0, 0, 255, 0,
    0, 0, 0, 255, 255, 255, 255,
  ]);
  const idat = zlib.deflateSync(rawScanlines);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ============================================================================
// Unit Tests
// ============================================================================

test('PDF extractor handles default 1..10 pagination, scanned/empty page detection, and maxChars budget', async () => {
  const pageTexts = Array.from({ length: 12 }, (_, idx) => {
    const p = idx + 1;
    if (p === 3 || p === 8) return ''; // Simulated scanned / empty pages
    return `Lecture Slide Page ${p}\nKey formula F_${p} = m * a`;
  });
  const pdfBuf = buildPdfBuffer(pageTexts);

  const firstBatch = await extractFileContent(pdfBuf, { fileName: 'lecture01.pdf' });
  assert.equal(firstBatch.ok, true);
  assert.equal(firstBatch.format, 'pdf');
  assert.equal(firstBatch.totalPages, 12);
  assert.equal(firstBatch.pageStart, 1);
  assert.equal(firstBatch.pageEnd, 10);
  assert.equal(firstBatch.pages.length, 10);
  assert.deepEqual(firstBatch.emptyOrScannedPages, [3, 8]);
  assert.ok(firstBatch.pages[0].text.includes('Lecture Slide Page 1'));
  assert.equal(firstBatch.pages[2].charCount, 0);
  assert.equal(firstBatch.hasMore, true);
  assert.equal(firstBatch.nextPage, 11);

  const secondBatch = await extractFileContent(pdfBuf, {
    fileName: 'lecture01.pdf',
    pageStart: firstBatch.nextPage!,
  });
  assert.equal(secondBatch.format, 'pdf');
  assert.equal(secondBatch.pageStart, 11);
  assert.equal(secondBatch.pageEnd, 12);
  assert.equal(secondBatch.pages.length, 2);
  assert.ok(secondBatch.pages[1].text.includes('Lecture Slide Page 12'));
  assert.equal(secondBatch.hasMore, false);
  assert.equal(secondBatch.nextPage, null);

  // Tight maxChars budget stops cleanly at page boundary without infinite loop
  const budgetBatch = await extractFileContent(pdfBuf, {
    fileName: 'lecture01.pdf',
    pageStart: 1,
    pageEnd: 10,
    maxChars: 65,
  });
  assert.equal(budgetBatch.format, 'pdf');
  assert.equal(budgetBatch.pageStart, 1);
  assert.equal(budgetBatch.pageEnd, 1);
  assert.equal(budgetBatch.hasMore, true);
  assert.equal(budgetBatch.nextPage, 2);
});

test('PPTX extractor sorts slideN.xml numerically, resolves speaker notes, and paginates by slide range', async () => {
  // Out-of-order insertion (slide10 before slide2) to verify numeric sorting rather than lexicographical sorting
  const slidesInput = [1, 10, 2, 3, 11, 4, 5, 6, 7, 8, 9].map((num) => ({
    rawNum: num,
    paragraphs: [`第 ${num} 页标题`, `核心要点 #${num}`],
    notes: num === 2 ? '教师备注：重点讲解流水线冒险' : num === 10 ? '教师备注：期末复习范围' : undefined,
    notesFileIndex: num === 10 ? 99 : undefined, // Exercises _rels/slide10.xml.rels target resolution
  }));
  const pptxBuf = buildPptxBuffer(slidesInput);

  const res1 = await extractFileContent(pptxBuf, { fileName: 'week2.pptx', pageStart: 1, pageEnd: 3 });
  assert.equal(res1.format, 'pptx');
  assert.equal(res1.totalSlides, 11);
  assert.equal(res1.pageStart, 1);
  assert.equal(res1.pageEnd, 3);
  assert.equal(res1.slides.length, 3);
  assert.equal(res1.slides[0].slideNumber, 1);
  assert.ok(res1.slides[0].text.includes('第 1 页标题'));
  assert.equal(res1.slides[1].slideNumber, 2);
  assert.ok(res1.slides[1].text.includes('第 2 页标题'));
  assert.equal(res1.slides[1].notes, '教师备注：重点讲解流水线冒险');
  assert.equal(res1.hasMore, true);
  assert.equal(res1.nextPage, 4);

  const res2 = await extractFileContent(pptxBuf, { fileName: 'week2.pptx', pageStart: 10, pageEnd: 11 });
  assert.equal(res2.format, 'pptx');
  assert.equal(res2.slides.length, 2);
  assert.ok(res2.slides[0].text.includes('第 10 页标题'));
  assert.equal(res2.slides[0].notes, '教师备注：期末复习范围');
  assert.equal(res2.hasMore, false);
  assert.equal(res2.nextPage, null);
});

test('DOCX extractor preserves headings, paragraphs, nested lists, excludes deleted revisions, and renders Markdown tables', async () => {
  const docxBuf = buildDocxBuffer();
  const full = await extractFileContent(docxBuf, { fileName: 'syllabus.docx' });
  assert.equal(full.format, 'docx');
  assert.ok(full.text.includes('# CIE6053 课程大纲'));
  assert.ok(full.text.includes('本课程介绍 AI 芯片架构与设计流程。'));
  assert.ok(!full.text.includes('旧版已删除内容'));
  assert.ok(full.text.includes('## 评分标准'));
  assert.ok(full.text.includes('- 平时作业'));
  assert.ok(full.text.includes('  - 实验报告提交要求'));
  assert.ok(full.text.includes('| 项目 | 占比 \\| 说明 |\n| --- | --- |\n| Labs | 40% |\n| Final | 60% |'));

  // Verify offset + maxChars pagination reconstructs exact full text
  let offset = 0;
  let combined = '';
  let steps = 0;
  while (true) {
    steps++;
    assert.ok(steps < 20);
    const page = await extractFileContent(docxBuf, { fileName: 'syllabus.docx', offset, maxChars: 35 });
    assert.equal(page.format, 'docx');
    combined += page.text;
    if (!page.hasMore) {
      assert.equal(page.nextOffset, null);
      break;
    }
    assert.notEqual(page.nextOffset, null);
    offset = page.nextOffset!;
  }
  assert.equal(combined, full.text);
});

test('XLSX extractor resolves workbook _rels, sharedStrings, inlineStr, and aligns sparse columns (A1/C1)', async () => {
  const xlsxBuf = buildXlsxBuffer();
  const res = await extractFileContent(xlsxBuf, { fileName: 'grades.xlsx' });
  assert.equal(res.format, 'xlsx');
  assert.deepEqual(res.sheetNames, ['成绩单', '统计汇总']);
  assert.equal(res.sheets[0].columnCount, 4); // Empty formatted cell XFD2 did not inflate columns to 16384!
  assert.ok(!res.text.includes('ZONGPING')); // East Asian phonetic <rPh> excluded
  // Verify A1='姓名', B1='', C1='总评分数', D1='' sparse alignment
  assert.ok(res.text.includes('## Sheet: 成绩单'));
  assert.ok(res.text.includes('| 姓名 |  | 总评分数 |  |'));
  assert.ok(res.text.includes('| 张三 | CIE6053 | 96.5 | TRUE |'));
  assert.ok(res.text.includes('## Sheet: 统计汇总'));
  assert.ok(res.text.includes('| Average | 91.25 |'));
});

test('IPYNB extractor numbers Markdown/Code cells, strips ANSI codes, and omits embedded Base64 image blobs', async () => {
  const fakePngBase64 = Buffer.alloc(1024, 0x42).toString('base64');
  const notebook = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { kernelspec: { language: 'python' } },
    cells: [
      {
        cell_type: 'markdown',
        source: [
          '# 实验一：卷积神经网络\n',
          `示意图：![arch](data:image/png;base64,${fakePngBase64})`,
        ],
      },
      {
        cell_type: 'code',
        source: ['import torch\n', 'print("device ok", 1 + 1)'],
        outputs: [
          { output_type: 'stream', name: 'stdout', text: ['device ok 2\n'] },
          {
            output_type: 'display_data',
            data: {
              'text/plain': ['<Figure size 640x480 with 1 Axes>'],
              'image/png': fakePngBase64,
            },
          },
          {
            output_type: 'error',
            ename: 'ValueError',
            evalue: 'bad shape',
            traceback: ['\x1b[0;31mValueError\x1b[0m: bad shape'],
          },
        ],
      },
    ],
  };

  const ipynbBuf = Buffer.from(JSON.stringify(notebook), 'utf8');
  const res = await extractFileContent(ipynbBuf, { fileName: 'lab1.ipynb' });
  assert.equal(res.format, 'ipynb');
  assert.equal(res.totalCells, 2);
  assert.equal(res.omittedImageCount, 2);
  assert.ok(res.text.includes('### Cell 1 [Markdown]'));
  assert.ok(res.text.includes('### Cell 2 [Code]'));
  assert.ok(res.text.includes('```python\nimport torch\nprint("device ok", 1 + 1)\n```'));
  assert.ok(res.text.includes('device ok 2'));
  assert.ok(res.text.includes('<Figure size 640x480 with 1 Axes>'));
  assert.ok(res.text.includes('[图像输出已省略]'));
  assert.ok(res.text.includes('ValueError: bad shape'));
  assert.ok(!res.text.includes('\x1b['));
  assert.ok(!res.text.includes(fakePngBase64.slice(0, 64)));
});

test('ZIP extractor lists Central Directory, recursively extracts archiveEntry in memory, and blocks ZipBombs / traversal / XML entity attacks', async () => {
  const innerDocx = buildDocxBuffer();
  const innerPdf = buildPdfBuffer(['Inner PDF Page 1', 'Inner PDF Page 2']);
  const zipBuf = buildZipBuffer([
    { path: '第1周/', data: '', method: 0 },
    { path: '第1周/实验说明.md', data: '# 实验说明\n请使用 Verilog 完成设计。', useDataDescriptor: true },
    { path: 'docs/syllabus.docx', data: innerDocx },
    { path: 'slides/handout.pdf', data: innerPdf },
  ]);

  // 1. Directory listing without disk extraction
  const listing = await extractFileContent(zipBuf, { fileName: 'courseware.zip' });
  assert.equal(listing.format, 'zip');
  assert.equal(listing.totalEntries, 4);
  assert.equal(listing.truncated, false);
  assert.equal(listing.entries[0].isDirectory, true);
  assert.equal(listing.entries[1].path, '第1周/实验说明.md');
  assert.ok(listing.entries[1].uncompressedBytes > 0);

  // 2. Recursive single-entry extraction for UTF-8 Markdown, DOCX, and paginated PDF
  const mdEntry = await extractFileContent(zipBuf, {
    fileName: 'courseware.zip',
    archiveEntry: '第1周/实验说明.md',
  });
  assert.equal(mdEntry.format, 'text');
  assert.equal(mdEntry.fileName, '第1周/实验说明.md');
  assert.ok(mdEntry.text.includes('请使用 Verilog 完成设计'));

  const docxEntry = await extractFileContent(zipBuf, {
    fileName: 'courseware.zip',
    archiveEntry: 'docs/syllabus.docx',
  });
  assert.equal(docxEntry.format, 'docx');
  assert.ok(docxEntry.text.includes('# CIE6053 课程大纲'));

  const pdfEntry = await extractFileContent(zipBuf, {
    fileName: 'courseware.zip',
    archiveEntry: 'slides/handout.pdf',
    pageStart: 2,
    pageEnd: 2,
  });
  assert.equal(pdfEntry.format, 'pdf');
  assert.equal(pdfEntry.totalPages, 2);
  assert.equal(pdfEntry.pages[0].text, 'Inner PDF Page 2');

  // 3. Declared entry size exceeding maxArchiveEntryBytes returns structured too_large
  const entryTooLarge = await extractFileContent(zipBuf, {
    fileName: 'courseware.zip',
    archiveEntry: 'docs/syllabus.docx',
    maxArchiveEntryBytes: 32,
  });
  assert.equal(entryTooLarge.ok, false);
  assert.equal(entryTooLarge.format, 'too_large');
  assert.equal(entryTooLarge.errorCode, 'ARCHIVE_ENTRY_TOO_LARGE');
  assert.equal(entryTooLarge.detectedFormat, 'docx');
  assert.equal(entryTooLarge.limitBytes, 32);

  // 4. Liar-Header Zip Bomb (Central Directory lies that uncompressedSize=64 bytes, actual Deflate inflates to 512 KiB)
  const liarBombZip = buildZipBuffer([
    {
      path: 'bomb.txt',
      data: Buffer.alloc(512 * 1024, 0x41),
      method: 8,
      overrideCentralUncompressedSize: 64,
    },
  ]);
  await assert.rejects(
    () =>
      extractFileContent(liarBombZip, {
        fileName: 'liar-bomb.zip',
        archiveEntry: 'bomb.txt',
        maxArchiveEntryBytes: 4096,
      }),
    (err: unknown) => err instanceof FileReaderError && err.code === 'ZIP_BOMB_DETECTED',
  );

  // 5. Entry count bomb
  const manyEntriesZip = buildZipBuffer(
    Array.from({ length: 15 }, (_, i) => ({ path: `f${i}.txt`, data: 'x' })),
  );
  await assert.rejects(
    () => extractFileContent(manyEntriesZip, { fileName: 'many.zip', maxZipEntries: 10 }),
    (err: unknown) => err instanceof FileReaderError && err.code === 'ZIP_BOMB_DETECTED',
  );

  // 6. Path traversal in archiveEntry or inside ZIP Central Directory
  await assert.rejects(
    () => extractFileContent(zipBuf, { fileName: 'courseware.zip', archiveEntry: '../etc/passwd' }),
    (err: unknown) => err instanceof FileReaderError && err.code === 'PATH_TRAVERSAL',
  );

  const traversalZip = buildZipBuffer([{ path: '../../outside.txt', data: 'evil' }]);
  await assert.rejects(
    () => extractFileContent(traversalZip, { fileName: 'evil.zip' }),
    (err: unknown) => err instanceof FileReaderError && err.code === 'PATH_TRAVERSAL',
  );

  // 7. XML Billion Laughs Entity Expansion inside OOXML
  const xmlBombDocx = buildZipBuffer([
    {
      path: 'word/document.xml',
      data:
        '<?xml version="1.0"?>' +
        '<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">]>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>&lol2;</w:t></w:r></w:p></w:body></w:document>',
    },
  ]);
  await assert.rejects(
    () => extractFileContent(xmlBombDocx, { fileName: 'bomb.docx' }),
    (err: unknown) => err instanceof FileReaderError && err.code === 'XML_ENTITY_NOT_ALLOWED',
  );
});

test('Blackboard extensionless xid-12345 files are accurately identified via Magic Bytes and binary garbage is rejected', async () => {
  const cases: Array<{ buf: Buffer; expected: string }> = [
    { buf: buildPdfBuffer(['Magic PDF']), expected: 'pdf' },
    { buf: buildPptxBuffer([{ rawNum: 1, paragraphs: ['Magic Slide'] }]), expected: 'pptx' },
    { buf: buildDocxBuffer(), expected: 'docx' },
    { buf: buildXlsxBuffer(), expected: 'xlsx' },
    {
      buf: Buffer.from(JSON.stringify({ nbformat: 4, nbformat_minor: 2, cells: [{ cell_type: 'markdown', source: ['hi'] }] })),
      expected: 'ipynb',
    },
    { buf: buildZipBuffer([{ path: 'code/main.c', data: 'int main() { return 0; }\n' }]), expected: 'zip' },
    { buf: Buffer.from('def fib(n):\n    return n if n < 2 else fib(n-1) + fib(n-2)\n', 'utf8'), expected: 'text' },
    { buf: buildPngBuffer(), expected: 'image' },
  ];

  for (const c of cases) {
    assert.equal(
      detectFileFormat({ data: c.buf, fileName: 'xid-884801_1', mimeType: 'application/octet-stream' }),
      c.expected,
    );
    const extracted = await extractFileContent(c.buf, {
      fileName: 'xid-884801_1',
      mimeType: 'application/octet-stream',
    });
    assert.equal(extracted.ok, true);
    assert.equal(extracted.format, c.expected);
  }

  // Binary garbage with NUL bytes disguised as .txt or extensionless xid must NOT leak Mojibake
  const binaryGarbage = Buffer.from([0x13, 0x37, 0x00, 0xff, 0xfe, 0x89, 0x00, 0x42]);
  const rejectedTxt = await extractFileContent(binaryGarbage, { fileName: 'fake.txt', mimeType: 'text/plain' });
  assert.equal(rejectedTxt.ok, false);
  assert.equal(rejectedTxt.format, 'unsupported');

  // Legacy OLE2 .doc binary header
  const ole2Doc = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x01]);
  const rejectedOle2 = await extractFileContent(ole2Doc, { fileName: 'legacy.doc' });
  assert.equal(rejectedOle2.ok, false);
  assert.equal(rejectedOle2.format, 'unsupported');
  assert.ok(rejectedOle2.message.includes('OLE2'));
});

test('UTF-8 CJK + astral surrogate pairs and UTF-16 BOM text paginate across boundaries without lone surrogates', async () => {
  const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const fullSource = Array.from(
    { length: 25 },
    (_, i) => `第${i + 1}行：香港中文大学（深圳）AI芯片课程 🧮𝕏😀 公式推导`,
  ).join('\n');
  const utf8Buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(fullSource, 'utf8')]);

  let offset = 0;
  let reassembled = '';
  while (true) {
    // Odd maxChars=19 intentionally collides with UTF-16 surrogate pair boundaries
    const page = await extractFileContent(utf8Buf, { fileName: 'notes.txt', offset, maxChars: 19 });
    assert.equal(page.format, 'text');
    assert.equal(page.encoding, 'utf-8');
    assert.equal(loneSurrogateRe.test(page.text), false, 'Page slice must not contain unpaired UTF-16 surrogates');
    reassembled += page.text;
    if (!page.hasMore) break;
    offset = page.nextOffset!;
  }
  assert.equal(reassembled, fullSource);

  // UTF-16LE BOM & UTF-16BE BOM
  const utf16LePayload = Buffer.from('UTF-16LE 中文与 Emoji 🚀 测试\n第二行', 'utf16le');
  const utf16LeBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16LePayload]);
  const leRes = await extractFileContent(utf16LeBuf, { fileName: 'xid-utf16le' });
  assert.equal(leRes.format, 'text');
  assert.equal(leRes.encoding, 'utf-16le');
  assert.equal(leRes.text, 'UTF-16LE 中文与 Emoji 🚀 测试\n第二行');

  const utf16BePayload = Buffer.from(utf16LePayload);
  for (let i = 0; i < utf16BePayload.length; i += 2) {
    const tmp = utf16BePayload[i];
    utf16BePayload[i] = utf16BePayload[i + 1];
    utf16BePayload[i + 1] = tmp;
  }
  const utf16BeBuf = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16BePayload]);
  const beRes = await extractFileContent(utf16BeBuf, { fileName: 'xid-utf16be' });
  assert.equal(beRes.format, 'text');
  assert.equal(beRes.encoding, 'utf-16be');
  assert.equal(beRes.text, 'UTF-16LE 中文与 Emoji 🚀 测试\n第二行');
});

test('PNG image extraction and size guards (40 MiB document / 5 MiB image defaults + overrides + extractFileFromPath)', async () => {
  assert.equal(DEFAULT_MAX_DOCUMENT_BYTES, 40 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_IMAGE_BYTES, 5 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_ARCHIVE_ENTRY_BYTES, 30 * 1024 * 1024);

  const pngBuf = buildPngBuffer();
  const imgRes = await extractFileContent(pngBuf, { fileName: 'circuit.png' });
  assert.equal(imgRes.ok, true);
  assert.equal(imgRes.format, 'image');
  assert.equal(imgRes.mimeType, 'image/png');
  assert.equal(imgRes.sizeBytes, pngBuf.length);
  assert.equal(Buffer.from(imgRes.base64, 'base64').equals(pngBuf), true);

  // Image exceeding maxImageBytes returns structured too_large without crashing
  const overImg = await extractFileContent(pngBuf, { fileName: 'huge.png', maxImageBytes: 32 });
  assert.equal(overImg.ok, false);
  assert.equal(overImg.format, 'too_large');
  assert.equal(overImg.detectedFormat, 'image');
  assert.equal(overImg.sizeBytes, pngBuf.length);
  assert.equal(overImg.limitBytes, 32);

  // Pre-download metadata check helper (for HEAD / probeFileUrl callers)
  const preCheck = checkFileSizeLimit({
    fileName: 'recording.pdf',
    mimeType: 'application/pdf',
    sizeBytes: DEFAULT_MAX_DOCUMENT_BYTES + 1,
  });
  assert.notEqual(preCheck, null);
  assert.equal(preCheck!.detectedFormat, 'pdf');
  assert.equal(preCheck!.limitBytes, DEFAULT_MAX_DOCUMENT_BYTES);

  // Local path stat-first guard in isolated temp dir
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-file-reader-test-'));
  try {
    const localPdfPath = path.join(tmpDir, 'xid-local');
    const pdfBuf = buildPdfBuffer(['Local stat test']);
    await fs.writeFile(localPdfPath, pdfBuf);

    const tooBigLocal = await extractFileFromPath(localPdfPath, { maxDocumentBytes: 16, maxImageBytes: 16 });
    assert.equal(tooBigLocal.ok, false);
    assert.equal(tooBigLocal.format, 'too_large');
    assert.equal(tooBigLocal.detectedFormat, 'pdf');
    assert.equal(tooBigLocal.sizeBytes, pdfBuf.length);
    assert.equal(tooBigLocal.limitBytes, 16);

    const okLocal = await extractFileFromPath(localPdfPath);
    assert.equal(okLocal.format, 'pdf');
    assert.equal(okLocal.pages[0].text, 'Local stat test');

    // Directory path must fail explicitly with NOT_A_FILE
    await assert.rejects(
      () => extractFileFromPath(tmpDir),
      (err: unknown) => err instanceof FileReaderError && err.code === 'NOT_A_FILE',
    );
  } finally {
    const resolvedTmp = path.resolve(tmpDir);
    const resolvedOsTmp = path.resolve(os.tmpdir());
    assert.ok(resolvedTmp.startsWith(resolvedOsTmp + path.sep));
    await fs.rm(resolvedTmp, { recursive: true, force: true });
  }
});

test('security and boundary regressions: O(N) DOCTYPE ReDoS guard, OOXML 4 MiB DOM cap, extensionless ZIP image limit, NaN/Infinity & MAX_PAGE_WINDOW', async () => {
  // 1. O(N) linear-time rejection of repeated unclosed '<!DOCTYPE ' payload (no quadratic backtracking)
  const redosPayload = '<?xml version="1.0"?>' + '<!DOCTYPE '.repeat(25_000) + '<w:document/>';
  const redosDocx = buildZipBuffer([{ path: 'word/document.xml', data: redosPayload }]);
  const t0 = performance.now();
  await assert.rejects(
    () => extractFileContent(redosDocx, { fileName: 'redos.docx' }),
    (err: unknown) => err instanceof FileReaderError && err.code === 'XML_ENTITY_NOT_ALLOWED',
  );
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 200, `Expected linear-time DOCTYPE rejection (<200ms), got ${elapsedMs.toFixed(1)}ms`);

  // 2. VPS container memory budget: OOXML single XML capped at 4 MiB, cumulative at 16 MiB
  assert.equal(DEFAULT_MAX_OOXML_SINGLE_XML_BYTES, 4 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_OOXML_TOTAL_UNCOMPRESSED_BYTES, 16 * 1024 * 1024);
  const oversizedXml =
    '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>' +
    'A'.repeat(DEFAULT_MAX_OOXML_SINGLE_XML_BYTES + 1024) +
    '</w:t></w:r></w:p></w:body></w:document>';
  const oversizedOoxmlDocx = buildZipBuffer([{ path: 'word/document.xml', data: oversizedXml }]);
  await assert.rejects(
    () => extractFileContent(oversizedOoxmlDocx, { fileName: 'huge-xml.docx' }),
    (err: unknown) => err instanceof FileReaderError && err.code === 'ZIP_BOMB_DETECTED',
  );

  // 3. Extensionless image inside ZIP must still enforce maxImageBytes (not overridden by maxArchiveEntryBytes)
  const pngBuf = buildPngBuffer();
  const zipWithExtensionlessPng = buildZipBuffer([{ path: 'assets/xid-diagram', data: pngBuf }]);
  const innerImgOver = await extractFileContent(zipWithExtensionlessPng, {
    fileName: 'bundle.zip',
    archiveEntry: 'assets/xid-diagram',
    maxImageBytes: 24,
    maxArchiveEntryBytes: 1024 * 1024,
  });
  assert.equal(innerImgOver.ok, false);
  assert.equal(innerImgOver.format, 'too_large');
  assert.equal(innerImgOver.errorCode, 'ARCHIVE_ENTRY_TOO_LARGE');
  assert.equal(innerImgOver.detectedFormat, 'image');
  assert.equal(innerImgOver.sizeBytes, pngBuf.length);
  assert.equal(innerImgOver.limitBytes, 24);

  // 4. NaN / Infinity numeric inputs fall back cleanly and MAX_PAGE_WINDOW caps scanned PDF single-call traversal
  assert.equal(MAX_PAGE_WINDOW, 50);
  const nanText = await extractFileContent(Buffer.from('Hello CUHKSZ', 'utf8'), {
    fileName: 'readme.txt',
    offset: Number.NaN,
    maxChars: Number.NaN,
  });
  assert.equal(nanText.format, 'text');
  assert.equal(nanText.offset, 0);
  assert.equal(nanText.text, 'Hello CUHKSZ');

  const scanned65Pdf = buildPdfBuffer(Array.from({ length: 65 }, () => ''));
  const cappedPdf = await extractFileContent(scanned65Pdf, {
    fileName: 'scanned.pdf',
    pageStart: 1,
    pageEnd: 10_000,
  });
  assert.equal(cappedPdf.format, 'pdf');
  assert.equal(cappedPdf.totalPages, 65);
  assert.equal(cappedPdf.pageStart, 1);
  assert.equal(cappedPdf.pageEnd, 50);
  assert.equal(cappedPdf.pages.length, 50);
  assert.equal(cappedPdf.emptyOrScannedPages.length, 50);
  assert.equal(cappedPdf.hasMore, true);
  assert.equal(cappedPdf.nextPage, 51);

  const nanPdf = await extractFileContent(scanned65Pdf, {
    fileName: 'scanned.pdf',
    pageStart: Number.NaN,
    pageEnd: Number.POSITIVE_INFINITY,
  });
  assert.equal(nanPdf.format, 'pdf');
  assert.equal(nanPdf.pageStart, 1);
  assert.equal(nanPdf.pageEnd, 10);
});

test('esbuild bundles src/file-reader.ts into standalone Node 22 ESM without missing worker or dynamic dependency errors', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-file-reader-bundle-'));
  try {
    const outFile = path.join(tmpDir, 'file-reader.bundle.mjs');
    const buildResult = await esbuild({
      entryPoints: [path.resolve('src/file-reader.ts')],
      outfile: outFile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      banner: {
        js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
      },
    });
    assert.equal(buildResult.warnings.length, 0);

    await fs.writeFile(path.join(tmpDir, 'sample.pdf'), buildPdfBuffer(['Bundled PDF Page 1']));
    await fs.writeFile(path.join(tmpDir, 'sample.docx'), buildDocxBuffer());
    await fs.writeFile(
      path.join(tmpDir, 'sample.pptx'),
      buildPptxBuffer([{ rawNum: 1, paragraphs: ['Bundled PPTX'], notes: 'Note 1' }]),
    );

    const runnerPath = path.join(tmpDir, 'runner.mjs');
    await fs.writeFile(
      runnerPath,
      [
        `import { extractFileFromPath } from './file-reader.bundle.mjs';`,
        `const pdf = await extractFileFromPath('./sample.pdf');`,
        `const docx = await extractFileFromPath('./sample.docx');`,
        `const pptx = await extractFileFromPath('./sample.pptx');`,
        `process.stdout.write(JSON.stringify({`,
        `  pdfText: pdf.pages?.[0]?.text,`,
        `  docxOk: docx.format === 'docx' && docx.text.includes('# CIE6053 课程大纲'),`,
        `  pptxText: pptx.slides?.[0]?.text,`,
        `  pptxNotes: pptx.slides?.[0]?.notes,`,
        `}));`,
      ].join('\n'),
      'utf8',
    );

    // Execute in an isolated child Node process whose CWD and file location have no node_modules
    const { stdout, stderr } = await execFileAsync(process.execPath, [runnerPath], { cwd: tmpDir });
    assert.equal(stderr, '');
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.pdfText, 'Bundled PDF Page 1');
    assert.equal(parsed.docxOk, true);
    assert.equal(parsed.pptxText, 'Bundled PPTX');
    assert.equal(parsed.pptxNotes, 'Note 1');
  } finally {
    const resolvedTmp = path.resolve(tmpDir);
    const resolvedOsTmp = path.resolve(os.tmpdir());
    assert.ok(resolvedTmp.startsWith(resolvedOsTmp + path.sep));
    await fs.rm(resolvedTmp, { recursive: true, force: true });
  }
});
