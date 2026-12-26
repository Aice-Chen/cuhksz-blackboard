import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { load } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import { getDocumentProxy } from 'unpdf';

export const DEFAULT_MAX_DOCUMENT_BYTES = 40 * 1024 * 1024;
export const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_ARCHIVE_ENTRY_BYTES = 30 * 1024 * 1024;
export const DEFAULT_MAX_OOXML_TOTAL_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_OOXML_SINGLE_XML_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_ZIP_ENTRIES = 10_000;
export const DEFAULT_ZIP_LIST_LIMIT = 500;
export const DEFAULT_MAX_CHARS = 30_000;
export const DEFAULT_PAGE_WINDOW = 10;
export const MAX_PAGE_WINDOW = 50;
export const MAX_ARCHIVE_RECURSION_DEPTH = 2;

export type SupportedFileFormat = 'pdf' | 'pptx' | 'docx' | 'xlsx' | 'ipynb' | 'zip' | 'text' | 'image';
export type DetectedFileFormat = SupportedFileFormat | 'unsupported';
export type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export type FileReaderErrorCode =
  | 'ZIP_BOMB_DETECTED'
  | 'XML_ENTITY_NOT_ALLOWED'
  | 'PATH_TRAVERSAL'
  | 'ARCHIVE_ENTRY_NOT_FOUND'
  | 'ARCHIVE_ENTRY_IS_DIRECTORY'
  | 'ENCRYPTED_ARCHIVE_ENTRY'
  | 'UNSUPPORTED_COMPRESSION'
  | 'ARCHIVE_RECURSION_LIMIT'
  | 'CORRUPT_ARCHIVE'
  | 'CORRUPT_DOCUMENT'
  | 'NOT_A_FILE';

export class FileReaderError extends Error {
  readonly code: FileReaderErrorCode;

  constructor(code: FileReaderErrorCode, message: string) {
    super(message);
    this.name = 'FileReaderError';
    this.code = code;
  }
}

export interface ExtractFileOptions {
  fileName?: string;
  mimeType?: string;
  pageStart?: number;
  pageEnd?: number;
  offset?: number;
  maxChars?: number;
  archiveEntry?: string;
  maxBytes?: number;
  maxDocumentBytes?: number;
  maxImageBytes?: number;
  maxArchiveEntryBytes?: number;
  maxZipListEntries?: number;
  maxZipEntries?: number;
}

export interface ExtractFileInput extends ExtractFileOptions {
  data: Buffer | Uint8Array;
}

export interface PdfPageContent {
  pageNumber: number;
  text: string;
  charCount: number;
}

export interface PdfExtractionResult {
  ok: true;
  format: 'pdf';
  fileName: string;
  sizeBytes: number;
  totalPages: number;
  pageStart: number;
  pageEnd: number;
  pages: PdfPageContent[];
  emptyOrScannedPages: number[];
  totalExtractedChars: number;
  hasMore: boolean;
  nextPage: number | null;
  warnings: string[];
}

export interface PptxSlideContent {
  slideNumber: number;
  text: string;
  notes: string;
}

export interface PptxExtractionResult {
  ok: true;
  format: 'pptx';
  fileName: string;
  sizeBytes: number;
  totalSlides: number;
  pageStart: number;
  pageEnd: number;
  slides: PptxSlideContent[];
  totalExtractedChars: number;
  hasMore: boolean;
  nextPage: number | null;
  warnings: string[];
}

export interface DocxExtractionResult {
  ok: true;
  format: 'docx';
  fileName: string;
  sizeBytes: number;
  text: string;
  offset: number;
  maxChars: number;
  totalChars: number;
  hasMore: boolean;
  nextOffset: number | null;
  warnings: string[];
}

export interface XlsxSheetSummary {
  name: string;
  rowCount: number;
  columnCount: number;
}

export interface XlsxExtractionResult {
  ok: true;
  format: 'xlsx';
  fileName: string;
  sizeBytes: number;
  sheetNames: string[];
  sheets: XlsxSheetSummary[];
  text: string;
  offset: number;
  maxChars: number;
  totalChars: number;
  hasMore: boolean;
  nextOffset: number | null;
  warnings: string[];
}

export interface IpynbExtractionResult {
  ok: true;
  format: 'ipynb';
  fileName: string;
  sizeBytes: number;
  totalCells: number;
  omittedImageCount: number;
  text: string;
  offset: number;
  maxChars: number;
  totalChars: number;
  hasMore: boolean;
  nextOffset: number | null;
  warnings: string[];
}

export interface ZipEntryInfo {
  path: string;
  isDirectory: boolean;
  compressedBytes: number;
  uncompressedBytes: number;
  encrypted?: boolean;
}

export interface ZipDirectoryResult {
  ok: true;
  format: 'zip';
  fileName: string;
  sizeBytes: number;
  totalEntries: number;
  truncated: boolean;
  entries: ZipEntryInfo[];
  warnings: string[];
}

export interface TextExtractionResult {
  ok: true;
  format: 'text';
  fileName: string;
  sizeBytes: number;
  encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030';
  text: string;
  offset: number;
  maxChars: number;
  totalChars: number;
  hasMore: boolean;
  nextOffset: number | null;
  warnings: string[];
}

export interface ImageExtractionResult {
  ok: true;
  format: 'image';
  fileName: string;
  mimeType: ImageMimeType;
  base64: string;
  sizeBytes: number;
  warnings: string[];
}

export interface FileTooLargeResult {
  ok: false;
  exceededLimit: true;
  errorCode: 'FILE_TOO_LARGE' | 'ARCHIVE_ENTRY_TOO_LARGE';
  format: 'too_large';
  fileName: string;
  detectedFormat: DetectedFileFormat;
  sizeBytes: number;
  limitBytes: number;
  message: string;
}

export interface UnsupportedFileResult {
  ok: false;
  exceededLimit: false;
  errorCode: 'UNSUPPORTED_FORMAT';
  format: 'unsupported';
  fileName: string;
  detectedFormat: 'unsupported';
  mimeType?: string;
  sizeBytes: number;
  message: string;
}

export type FileExtractionResult =
  | PdfExtractionResult
  | PptxExtractionResult
  | DocxExtractionResult
  | XlsxExtractionResult
  | IpynbExtractionResult
  | ZipDirectoryResult
  | TextExtractionResult
  | ImageExtractionResult
  | FileTooLargeResult
  | UnsupportedFileResult;

interface InternalExtractOptions extends ExtractFileOptions {
  _recursionDepth?: number;
}

interface ZipCentralEntry {
  rawPath: string;
  path: string;
  isDirectory: boolean;
  flags: number;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const KNOWN_TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.rst', '.adoc',
  '.py', '.pyi', '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx',
  '.java', '.kt', '.kts', '.scala', '.groovy',
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.jsonl', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.properties',
  '.csv', '.tsv', '.tex', '.bib', '.sty', '.cls',
  '.sql', '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd',
  '.r', '.rmd', '.m', '.jl', '.go', '.rs', '.swift', '.rb', '.php', '.pl', '.lua',
  '.hs', '.ml', '.mli', '.scm', '.lisp', '.clj', '.ex', '.exs', '.erl',
  '.v', '.sv', '.svh', '.vhd', '.vhdl', '.tcl', '.sdc', '.xdc', '.asm', '.s',
  '.cmake', '.mk', '.gradle', '.html', '.htm', '.xml', '.xsd', '.xsl', '.svg',
  '.css', '.scss', '.less', '.log', '.diff', '.patch', '.gitignore', '.gitattributes', '.editorconfig',
]);

const KNOWN_TEXT_BASENAMES = new Set([
  'makefile', 'gnumakefile', 'dockerfile', 'cmakelists.txt', 'readme', 'license', 'copying', 'changelog',
]);

const IMAGE_EXTENSIONS: Record<string, ImageMimeType> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Uint8Array): number {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toBufferView(data: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function normalizeMime(mimeType?: string): string {
  return (mimeType || '').split(';')[0].trim().toLowerCase();
}

function extOf(fileName?: string): string {
  if (!fileName) return '';
  const base = path.posix.basename(fileName.replace(/\\/g, '/')).toLowerCase();
  return path.posix.extname(base);
}

function baseNameOf(fileName?: string): string {
  if (!fileName) return '';
  return path.posix.basename(fileName.replace(/\\/g, '/')).toLowerCase();
}

function hasKnownTextName(fileName?: string, mimeType?: string): boolean {
  const ext = extOf(fileName);
  const base = baseNameOf(fileName);
  if (KNOWN_TEXT_EXTENSIONS.has(ext) || KNOWN_TEXT_BASENAMES.has(base)) return true;
  const mime = normalizeMime(mimeType);
  if (mime.startsWith('text/')) return true;
  return (
    mime === 'application/json' ||
    mime === 'application/ld+json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'application/x-javascript' ||
    mime === 'application/typescript' ||
    mime === 'application/x-yaml' ||
    mime === 'application/yaml' ||
    mime === 'application/sql' ||
    mime === 'application/x-sh' ||
    mime === 'application/x-tex' ||
    mime === 'application/x-latex'
  );
}

function detectImageMagic(buf: Buffer): ImageMimeType | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function isPdfMagic(buf: Buffer): boolean {
  // PDF spec allows %PDF- within first 1024 bytes, most commonly at offset 0 (or after UTF-8 BOM).
  const limit = Math.min(buf.length, 1024);
  const head = buf.subarray(0, limit);
  return head.includes('%PDF-');
}

function isZipMagic(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  const sig = buf.readUInt32LE(0);
  // 0x04034b50: Local file header; 0x06054b50: Empty archive EOCD; 0x08074b50: Spanned archive
  return sig === 0x04034b50 || sig === 0x06054b50 || sig === 0x08074b50;
}

function isKnownUnsupportedBinaryMagic(buf: Buffer): string | null {
  if (buf.length >= 8 &&
    buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0 &&
    buf[4] === 0xa1 && buf[5] === 0xb1 && buf[6] === 0x1a && buf[7] === 0xe1) {
    return '旧版二进制 Office 文档（OLE2 .doc/.xls/.ppt）暂不支持，请转换为 .docx/.xlsx/.pptx 或 PDF。';
  }
  if (buf.length >= 6 && buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc && buf[3] === 0xaf && buf[4] === 0x27 && buf[5] === 0x1c) {
    return '7z 压缩包格式暂不支持，仅支持标准 ZIP 格式。';
  }
  if (buf.length >= 4 && buf[0] === 0x52 && buf[1] === 0x61 && buf[2] === 0x72 && buf[3] === 0x21) {
    return 'RAR 压缩包格式暂不支持，仅支持标准 ZIP 格式。';
  }
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return 'GZIP 二进制压缩流暂不支持直接读取。';
  }
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return 'ELF 可执行二进制文件不支持文本提取。';
  }
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) {
    return 'WebAssembly 二进制模块不支持文本提取。';
  }
  if (buf.length >= 16 && buf.subarray(0, 15).toString('ascii') === 'SQLite format 3') {
    return 'SQLite 数据库二进制文件不支持直接文本提取。';
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return '音视频或容器媒体文件（MP4/MOV/HEIF）不支持文本提取。';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF') {
    const subType = buf.subarray(8, 12).toString('ascii');
    if (subType !== 'WEBP') {
      return `RIFF 多媒体二进制文件（${subType.trim() || '未知'}）不支持文本提取。`;
    }
  }
  return null;
}

function classifyZipSubtypeFromPaths(paths: Iterable<string>): 'docx' | 'pptx' | 'xlsx' | 'zip' {
  for (const p of paths) {
    const lower = p.toLowerCase();
    if (lower === 'word/document.xml') return 'docx';
    if (lower === 'xl/workbook.xml' || lower.startsWith('xl/worksheets/sheet')) return 'xlsx';
    if (lower === 'ppt/presentation.xml' || lower.startsWith('ppt/slides/slide')) return 'pptx';
  }
  return 'zip';
}

function sniffZipSubtypeFast(buf: Buffer): 'docx' | 'pptx' | 'xlsx' | 'zip' {
  try {
    const entries = parseZipCentralDirectory(buf, DEFAULT_MAX_ZIP_ENTRIES);
    return classifyZipSubtypeFromPaths(entries.map((e) => e.path));
  } catch {
    // Fallback for truncated header buffers (e.g., partial stat-head probes): check first 64 KiB local file headers.
    const head = buf.subarray(0, Math.min(buf.length, 65536)).toString('latin1').toLowerCase();
    if (head.includes('word/document.xml') || head.includes('word/')) return 'docx';
    if (head.includes('xl/workbook.xml') || head.includes('xl/')) return 'xlsx';
    if (head.includes('ppt/presentation.xml') || head.includes('ppt/')) return 'pptx';
    return 'zip';
  }
}

function looksLikeIpynbBuffer(buf: Buffer): boolean {
  if (buf.length < 15 || buf.includes(0x00)) return false;
  let start = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    start = 3;
  }
  while (start < buf.length && (buf[start] === 0x20 || buf[start] === 0x09 || buf[start] === 0x0a || buf[start] === 0x0d)) {
    start++;
  }
  if (start >= buf.length || buf[start] !== 0x7b) return false; // '{'

  let end = buf.length - 1;
  while (end > start && (buf[end] === 0x20 || buf[end] === 0x09 || buf[end] === 0x0a || buf[end] === 0x0d)) {
    end--;
  }
  if (buf[end] !== 0x7d) return false; // '}'

  const windowSize = 32768;
  const headText = buf.subarray(start, Math.min(buf.length, start + windowSize)).toString('utf8');
  const tailText = buf.length > start + windowSize
    ? buf.subarray(Math.max(start, buf.length - windowSize)).toString('utf8')
    : '';
  const hasCells = headText.includes('"cells"') || tailText.includes('"cells"') || headText.includes('"worksheets"');
  const hasNbformat = headText.includes('"nbformat"') || tailText.includes('"nbformat"');
  return hasCells && hasNbformat;
}

function hasUtf16Bom(buf: Buffer): 'utf-16le' | 'utf-16be' | null {
  if (buf.length >= 2) {
    // Reject UTF-32 LE BOM (\xFF\xFE\x00\x00)
    if (buf[0] === 0xff && buf[1] === 0xfe) {
      if (buf.length >= 4 && buf[2] === 0x00 && buf[3] === 0x00) return null;
      return 'utf-16le';
    }
    if (buf[0] === 0xfe && buf[1] === 0xff) {
      return 'utf-16be';
    }
  }
  return null;
}

function countSuspiciousControlChars(text: string): number {
  let bad = 0;
  const sampleLen = Math.min(text.length, 16384);
  for (let i = 0; i < sampleLen; i++) {
    const code = text.charCodeAt(i);
    if (code === 0) return sampleLen; // Embedded NUL is disallowed
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0c) {
      bad++;
    } else if (code === 0x7f) {
      bad++;
    }
  }
  return bad;
}

function tryDecodeTextBuffer(
  buf: Buffer,
  allowLegacyEncodingFallback: boolean,
): { text: string; encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030' } | null {
  if (buf.length === 0) {
    return { text: '', encoding: 'utf-8' };
  }
  const utf16 = hasUtf16Bom(buf);
  if (utf16) {
    const payload = buf.subarray(2);
    if (payload.length % 2 !== 0) return null;
    let decoded: string;
    if (utf16 === 'utf-16le') {
      decoded = new TextDecoder('utf-16le', { fatal: true }).decode(payload);
    } else {
      decoded = new TextDecoder('utf-16be', { fatal: true }).decode(payload);
    }
    const sampleLen = Math.max(1, Math.min(decoded.length, 16384));
    if (countSuspiciousControlChars(decoded) / sampleLen > 0.01) return null;
    return { text: sanitizeDecodedText(decoded), encoding: utf16 };
  }

  // Non-UTF-16 plain text must not contain NUL bytes.
  if (buf.includes(0x00)) {
    return null;
  }

  try {
    const hasUtf8Bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    const slice = hasUtf8Bom ? buf.subarray(3) : buf;
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(slice);
    const sampleLen = Math.max(1, Math.min(decoded.length, 16384));
    const maxRatio = allowLegacyEncodingFallback ? 0.01 : 0.002;
    if (countSuspiciousControlChars(decoded) / sampleLen > maxRatio) {
      return null;
    }
    return { text: sanitizeDecodedText(decoded), encoding: 'utf-8' };
  } catch {
    if (!allowLegacyEncodingFallback) return null;
    for (let trim = 0; trim <= 3 && trim < buf.length; trim++) {
      try {
        const decoded = new TextDecoder('gb18030', { fatal: true }).decode(
          trim === 0 ? buf : buf.subarray(0, buf.length - trim),
        );
        const sampleLen = Math.max(1, Math.min(decoded.length, 16384));
        if (countSuspiciousControlChars(decoded) / sampleLen > 0.01) {
          return null;
        }
        return { text: sanitizeDecodedText(decoded), encoding: 'gb18030' };
      } catch {
        // Retry if probe slice cut across a multi-byte GB18030 boundary.
      }
    }
    return null;
  }
}

function sanitizeDecodedText(raw: string): string {
  // Normalize CRLF / CR to LF and strip non-whitespace C0 control characters.
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0e-\x1f\x7f]/g, '');
}

function detectFormatFromMetadataOnly(fileName?: string, mimeType?: string): DetectedFileFormat {
  const ext = extOf(fileName);
  const mime = normalizeMime(mimeType);

  if (ext === '.pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === '.docx' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (ext === '.pptx' || mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') return 'pptx';
  if (ext === '.xlsx' || mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx';
  if (ext === '.ipynb' || mime === 'application/x-ipynb+json') return 'ipynb';
  if (ext === '.zip' || mime === 'application/zip' || mime === 'application/x-zip-compressed') return 'zip';
  if (ext in IMAGE_EXTENSIONS || mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp' || mime === 'image/gif') {
    return 'image';
  }
  if (hasKnownTextName(fileName, mimeType)) return 'text';
  return 'unsupported';
}

export function detectFileFormat(input: {
  data?: Uint8Array | Buffer;
  fileName?: string;
  mimeType?: string;
}): DetectedFileFormat {
  const { fileName, mimeType } = input;
  if (!input.data) {
    return detectFormatFromMetadataOnly(fileName, mimeType);
  }

  const buf = toBufferView(input.data);
  const ext = extOf(fileName);
  const mime = normalizeMime(mimeType);

  // 1. Magic byte signatures take highest priority (handles Blackboard extensionless xid-12345 and misnamed files).
  const imageMime = detectImageMagic(buf);
  if (imageMime) return 'image';

  if (isPdfMagic(buf)) return 'pdf';

  if (isZipMagic(buf)) {
    const zipSub = sniffZipSubtypeFast(buf);
    if (zipSub !== 'zip') return zipSub;
    if (ext === '.docx' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
    if (ext === '.pptx' || mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') return 'pptx';
    if (ext === '.xlsx' || mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx';
    return 'zip';
  }

  if (isKnownUnsupportedBinaryMagic(buf)) {
    return 'unsupported';
  }

  // 2. Jupyter Notebook (.ipynb) by extension, MIME, or JSON structural signature.
  if (ext === '.ipynb' || mime === 'application/x-ipynb+json' || looksLikeIpynbBuffer(buf)) {
    return 'ipynb';
  }

  // 3. If metadata claims a binary format (pdf/image/zip/ooxml) that failed magic bytes above, verify whether it is actually text or corrupt binary.
  const knownTextHint = hasKnownTextName(fileName, mimeType);
  if (buf.length === 0) {
    const metaFmt = detectFormatFromMetadataOnly(fileName, mimeType);
    return metaFmt === 'unsupported' ? 'text' : metaFmt;
  }

  // Check UTF-16 BOM or valid UTF-8 (or GB18030 when known text filename/MIME).
  const probeSlice = buf.length > 65536 ? cropUtf8SafeProbe(buf, 65536) : buf;
  if (!buf.includes(0x00) || hasUtf16Bom(buf) !== null) {
    const decoded = tryDecodeTextBuffer(probeSlice, knownTextHint);
    if (decoded !== null) {
      return 'text';
    }
  }

  return 'unsupported';
}

function cropUtf8SafeProbe(buf: Buffer, maxLen: number): Buffer {
  if (buf.length <= maxLen) return buf;
  const utf16 = hasUtf16Bom(buf);
  if (utf16) {
    let evenLen = maxLen - (maxLen % 2);
    if (evenLen >= 4) {
      const lastUnit = utf16 === 'utf-16le' ? buf.readUInt16LE(evenLen - 2) : buf.readUInt16BE(evenLen - 2);
      if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
        evenLen -= 2;
      }
    }
    return buf.subarray(0, evenLen);
  }
  // Avoid cutting inside a multi-byte UTF-8 sequence at the end of the probe window.
  let end = maxLen;
  while (end > maxLen - 4 && end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end);
}

export function resolveSizeLimitBytes(
  format: DetectedFileFormat,
  options?: Pick<ExtractFileOptions, 'maxBytes' | 'maxDocumentBytes' | 'maxImageBytes'>,
): number {
  if (typeof options?.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0) {
    return Math.floor(options.maxBytes);
  }
  if (format === 'image') {
    if (typeof options?.maxImageBytes === 'number' && Number.isFinite(options.maxImageBytes) && options.maxImageBytes > 0) {
      return Math.floor(options.maxImageBytes);
    }
    return DEFAULT_MAX_IMAGE_BYTES;
  }
  if (typeof options?.maxDocumentBytes === 'number' && Number.isFinite(options.maxDocumentBytes) && options.maxDocumentBytes > 0) {
    return Math.floor(options.maxDocumentBytes);
  }
  return DEFAULT_MAX_DOCUMENT_BYTES;
}

export function checkFileSizeLimit(input: {
  sizeBytes: number;
  fileName?: string;
  mimeType?: string;
  detectedFormat?: DetectedFileFormat;
  errorCode?: 'FILE_TOO_LARGE' | 'ARCHIVE_ENTRY_TOO_LARGE';
  maxBytes?: number;
  maxDocumentBytes?: number;
  maxImageBytes?: number;
}): FileTooLargeResult | null {
  const fileName = input.fileName || 'unnamed';
  const detectedFormat = input.detectedFormat ?? detectFormatFromMetadataOnly(input.fileName, input.mimeType);
  const limitBytes = resolveSizeLimitBytes(detectedFormat, input);
  if (input.sizeBytes <= limitBytes) {
    return null;
  }
  const errorCode = input.errorCode ?? 'FILE_TOO_LARGE';
  const kindLabel = errorCode === 'ARCHIVE_ENTRY_TOO_LARGE' ? '压缩包内目标文件' : '文件';
  return {
    ok: false,
    exceededLimit: true,
    errorCode,
    format: 'too_large',
    fileName,
    detectedFormat,
    sizeBytes: input.sizeBytes,
    limitBytes,
    message: `${kindLabel} "${fileName}" 大小（${input.sizeBytes} 字节）超出解析上限（${limitBytes} 字节，识别类型：${detectedFormat}）。`,
  };
}

function sanitizeInt(
  raw: number | undefined,
  defaultValue: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return defaultValue;
  }
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

function paginateText(fullText: string, rawOffset?: number, rawMaxChars?: number): {
  text: string;
  offset: number;
  maxChars: number;
  totalChars: number;
  hasMore: boolean;
  nextOffset: number | null;
} {
  const maxChars = sanitizeInt(rawMaxChars, DEFAULT_MAX_CHARS, 1);
  const totalChars = fullText.length;
  let offset = sanitizeInt(rawOffset, 0, 0, totalChars);
  // If caller passed an offset landing on a trailing low surrogate, step back to the high surrogate.
  if (offset > 0 && offset < totalChars) {
    const code = fullText.charCodeAt(offset);
    const prev = fullText.charCodeAt(offset - 1);
    if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
      offset--;
    }
  }

  let end = Math.min(totalChars, offset + maxChars);
  // Prevent splitting a UTF-16 surrogate pair across pages.
  if (end < totalChars && end > offset) {
    const lastCode = fullText.charCodeAt(end - 1);
    const nextCode = fullText.charCodeAt(end);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      if (end - 1 > offset) {
        end--;
      } else {
        end++;
      }
    }
  }

  const text = fullText.slice(offset, end);
  const hasMore = end < totalChars;
  return {
    text,
    offset,
    maxChars,
    totalChars,
    hasMore,
    nextOffset: hasMore ? end : null,
  };
}

// ============================================================================
// Compact Read-Only PKZIP Central Directory Parser
// ============================================================================

function safeBigUint64(buf: Buffer, offset: number, label: string): number {
  const val = buf.readBigUInt64LE(offset);
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new FileReaderError('ZIP_BOMB_DETECTED', `ZIP64 字段 ${label} 超出安全整数范围。`);
  }
  return Number(val);
}

function decodeZipFileName(nameBytes: Buffer, extraBytes: Buffer, utf8Flag: boolean): string {
  // Check Info-ZIP Unicode Path Extra Field (Header ID 0x7075).
  let pos = 0;
  while (pos + 4 <= extraBytes.length) {
    const headerId = extraBytes.readUInt16LE(pos);
    const dataSize = extraBytes.readUInt16LE(pos + 2);
    const dataStart = pos + 4;
    const dataEnd = dataStart + dataSize;
    if (dataEnd > extraBytes.length) break;
    if (headerId === 0x7075 && dataSize > 5) {
      const version = extraBytes[dataStart];
      const nameCrc = extraBytes.readUInt32LE(dataStart + 1);
      if (version === 1 && computeCrc32(nameBytes) === nameCrc) {
        return extraBytes.subarray(dataStart + 5, dataEnd).toString('utf8');
      }
    }
    pos = dataEnd;
  }

  if (utf8Flag) {
    return nameBytes.toString('utf8');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(nameBytes);
  } catch {
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(nameBytes);
    } catch {
      return nameBytes.toString('latin1');
    }
  }
}

function normalizeZipPath(rawPath: string): { normalized: string; unsafe: boolean } {
  if (rawPath.includes('\0')) {
    return { normalized: rawPath.replace(/\0/g, ''), unsafe: true };
  }
  const slashPath = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const rawSegments = slashPath.split('/');
  const cleanSegments: string[] = [];
  let unsafe = false;
  if (/^[a-zA-Z]:/.test(slashPath)) {
    unsafe = true;
  }
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      unsafe = true;
      continue;
    }
    cleanSegments.push(seg);
  }
  return { normalized: cleanSegments.join('/'), unsafe };
}

function findEocdOffset(buf: Buffer): number {
  if (buf.length < 22) {
    throw new FileReaderError('CORRUPT_ARCHIVE', 'ZIP 文件长度不足，缺少目录结尾记录（EOCD）。');
  }
  const minOffset = Math.max(0, buf.length - 22 - 0xffff);
  let fallback = -1;
  for (let pos = buf.length - 22; pos >= minOffset; pos--) {
    if (buf.readUInt32LE(pos) !== 0x06054b50) continue;
    const commentLen = buf.readUInt16LE(pos + 20);
    if (pos + 22 + commentLen === buf.length) {
      return pos;
    }
    if (fallback === -1) {
      fallback = pos;
    }
  }
  if (fallback !== -1) return fallback;
  throw new FileReaderError('CORRUPT_ARCHIVE', '未找到有效的 ZIP 中央目录结尾记录（EOCD）。');
}

function parseZipCentralDirectory(buf: Buffer, maxEntries = DEFAULT_MAX_ZIP_ENTRIES): ZipCentralEntry[] {
  const eocdOffset = findEocdOffset(buf);
  let totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdSize = buf.readUInt32LE(eocdOffset + 12);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);

  // Check for ZIP64 End of Central Directory Locator (20 bytes immediately preceding EOCD).
  if (
    (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) &&
    eocdOffset >= 20 &&
    buf.readUInt32LE(eocdOffset - 20) === 0x07064b50
  ) {
    const zip64EocdOffset = safeBigUint64(buf, eocdOffset - 12, 'zip64EocdOffset');
    if (zip64EocdOffset + 56 > buf.length || buf.readUInt32LE(zip64EocdOffset) !== 0x06064b50) {
      throw new FileReaderError('CORRUPT_ARCHIVE', 'ZIP64 目录结尾记录损坏。');
    }
    totalEntries = safeBigUint64(buf, zip64EocdOffset + 32, 'totalEntries');
    cdSize = safeBigUint64(buf, zip64EocdOffset + 40, 'cdSize');
    cdOffset = safeBigUint64(buf, zip64EocdOffset + 48, 'cdOffset');
  }

  if (totalEntries > maxEntries) {
    throw new FileReaderError(
      'ZIP_BOMB_DETECTED',
      `压缩包条目数（${totalEntries}）超过安全上限（${maxEntries}），已拦截潜在 Zip Bomb。`,
    );
  }

  if (totalEntries === 0) {
    return [];
  }

  if (cdOffset < 0 || cdOffset + cdSize > buf.length) {
    throw new FileReaderError('CORRUPT_ARCHIVE', 'ZIP 中央目录偏移越界或文件不完整。');
  }

  const entries: ZipCentralEntry[] = [];
  let ptr = cdOffset;
  const cdEnd = cdOffset + cdSize;

  while (ptr < cdEnd && entries.length < maxEntries) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new FileReaderError('CORRUPT_ARCHIVE', 'ZIP 中央目录条目头签名无效。');
    }
    const flags = buf.readUInt16LE(ptr + 8);
    const compressionMethod = buf.readUInt16LE(ptr + 10);
    const crc32 = buf.readUInt32LE(ptr + 16);
    let compressedSize = buf.readUInt32LE(ptr + 20);
    let uncompressedSize = buf.readUInt32LE(ptr + 24);
    const fileNameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const externalAttrs = buf.readUInt32LE(ptr + 38);
    let localHeaderOffset = buf.readUInt32LE(ptr + 42);

    const headerEnd = ptr + 46 + fileNameLen + extraLen + commentLen;
    if (headerEnd > buf.length) {
      throw new FileReaderError('CORRUPT_ARCHIVE', 'ZIP 中央目录条目长度越界。');
    }

    const nameBytes = buf.subarray(ptr + 46, ptr + 46 + fileNameLen);
    const extraBytes = buf.subarray(ptr + 46 + fileNameLen, ptr + 46 + fileNameLen + extraLen);

    // Parse ZIP64 Extended Information Extra Field (0x0001) when 32-bit fields hold 0xFFFFFFFF.
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      let ePos = 0;
      while (ePos + 4 <= extraBytes.length) {
        const tag = extraBytes.readUInt16LE(ePos);
        const size = extraBytes.readUInt16LE(ePos + 2);
        const dStart = ePos + 4;
        const dEnd = dStart + size;
        if (dEnd > extraBytes.length) break;
        if (tag === 0x0001) {
          let cursor = dStart;
          if (uncompressedSize === 0xffffffff && cursor + 8 <= dEnd) {
            uncompressedSize = safeBigUint64(extraBytes, cursor, 'uncompressedSize');
            cursor += 8;
          }
          if (compressedSize === 0xffffffff && cursor + 8 <= dEnd) {
            compressedSize = safeBigUint64(extraBytes, cursor, 'compressedSize');
            cursor += 8;
          }
          if (localHeaderOffset === 0xffffffff && cursor + 8 <= dEnd) {
            localHeaderOffset = safeBigUint64(extraBytes, cursor, 'localHeaderOffset');
          }
          break;
        }
        ePos = dEnd;
      }
    }

    const utf8Flag = (flags & 0x0800) !== 0;
    const rawPath = decodeZipFileName(nameBytes, extraBytes, utf8Flag);
    const { normalized, unsafe } = normalizeZipPath(rawPath);
    if (unsafe) {
      throw new FileReaderError('PATH_TRAVERSAL', `压缩包包含非法路径条目："${rawPath}"。`);
    }
    const isDirectory =
      rawPath.endsWith('/') ||
      rawPath.endsWith('\\') ||
      ((externalAttrs & 0x10) !== 0 && uncompressedSize === 0);

    if (normalized) {
      entries.push({
        rawPath,
        path: normalized,
        isDirectory,
        flags,
        compressionMethod,
        crc32,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
    }

    ptr = headerEnd;
  }

  if (ptr < cdEnd && entries.length >= maxEntries) {
    throw new FileReaderError(
      'ZIP_BOMB_DETECTED',
      `压缩包实际条目数超过安全上限（${maxEntries}），已拦截潜在 Zip Bomb。`,
    );
  }

  return entries;
}

function extractZipEntryBytes(buf: Buffer, entry: ZipCentralEntry, maxEntryBytes: number): Buffer {
  if (entry.isDirectory) {
    throw new FileReaderError('ARCHIVE_ENTRY_IS_DIRECTORY', `目标条目 "${entry.path}" 是目录而非文件。`);
  }
  if ((entry.flags & 0x0001) !== 0) {
    throw new FileReaderError('ENCRYPTED_ARCHIVE_ENTRY', `压缩包条目 "${entry.path}" 已加密，无法提取。`);
  }
  if (entry.uncompressedSize > maxEntryBytes) {
    throw new FileReaderError(
      'ZIP_BOMB_DETECTED',
      `压缩包条目 "${entry.path}" 解压后大小（${entry.uncompressedSize} 字节）超过安全上限（${maxEntryBytes} 字节）。`,
    );
  }
  if (entry.compressedSize < 0 || entry.compressedSize > buf.length) {
    throw new FileReaderError('CORRUPT_ARCHIVE', `压缩包条目 "${entry.path}" 压缩数据长度无效。`);
  }

  const localOffset = entry.localHeaderOffset;
  if (localOffset < 0 || localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
    throw new FileReaderError('CORRUPT_ARCHIVE', `压缩包条目 "${entry.path}" 本地文件头签名无效。`);
  }

  const localNameLen = buf.readUInt16LE(localOffset + 26);
  const localExtraLen = buf.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataStart < 0 || dataEnd > buf.length) {
    throw new FileReaderError('CORRUPT_ARCHIVE', `压缩包条目 "${entry.path}" 数据区间越界。`);
  }

  const compressedSlice = buf.subarray(dataStart, dataEnd);
  let output: Buffer;

  if (entry.compressionMethod === 0) {
    if (compressedSlice.length > maxEntryBytes) {
      throw new FileReaderError('ZIP_BOMB_DETECTED', `压缩包条目 "${entry.path}" 超出单条目解压上限。`);
    }
    output = Buffer.from(compressedSlice);
  } else if (entry.compressionMethod === 8) {
    try {
      output = zlib.inflateRawSync(compressedSlice, { maxOutputLength: maxEntryBytes });
    } catch (error: any) {
      if (error?.code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
        throw new FileReaderError(
          'ZIP_BOMB_DETECTED',
          `压缩包条目 "${entry.path}" 实际解压体积超出上限（${maxEntryBytes} 字节），已拦截潜在 Zip Bomb。`,
        );
      }
      throw new FileReaderError('CORRUPT_ARCHIVE', `压缩包条目 "${entry.path}" Deflate 解压失败。`);
    }
  } else {
    throw new FileReaderError(
      'UNSUPPORTED_COMPRESSION',
      `压缩包条目 "${entry.path}" 使用了暂不支持的压缩算法（method=${entry.compressionMethod}）。`,
    );
  }

  if (output.length !== entry.uncompressedSize) {
    throw new FileReaderError(
      'ZIP_BOMB_DETECTED',
      `压缩包条目 "${entry.path}" 实际解压大小（${output.length}）与目录声明（${entry.uncompressedSize}）不一致，已拦截异常压缩包。`,
    );
  }

  const actualCrc = computeCrc32(output);
  if (actualCrc !== (entry.crc32 >>> 0)) {
    throw new FileReaderError('CORRUPT_ARCHIVE', `压缩包条目 "${entry.path}" CRC32 校验失败，数据已损坏。`);
  }

  return output;
}

// ============================================================================
// Safe OOXML Reader & XML DOM Traversal Helpers
// ============================================================================

function assertSafeXml(xml: string, entryPath: string): void {
  // ECMA-376 OOXML parts must not contain DTD or ENTITY declarations.
  // Strict O(N) check without unbounded backtracking to prevent ReDoS on malformed inputs.
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new FileReaderError(
      'XML_ENTITY_NOT_ALLOWED',
      `文档内部组件 "${entryPath}" 含有不允许的 XML DTD 或实体声明，已拒绝解析。`,
    );
  }
}

class OoxmlArchiveReader {
  private readonly buf: Buffer;
  private readonly byLowerPath = new Map<string, ZipCentralEntry>();
  readonly entries: ZipCentralEntry[];
  private cumulativeBytes = 0;

  constructor(buf: Buffer) {
    this.buf = buf;
    this.entries = parseZipCentralDirectory(buf, DEFAULT_MAX_ZIP_ENTRIES);
    for (const entry of this.entries) {
      if (!entry.isDirectory) {
        this.byLowerPath.set(entry.path.toLowerCase(), entry);
      }
    }
  }

  has(entryPath: string): boolean {
    return this.byLowerPath.has(entryPath.toLowerCase());
  }

  readOptionalXml(entryPath: string): string | null {
    const entry = this.byLowerPath.get(entryPath.toLowerCase());
    if (!entry) return null;
    return this.readEntryXml(entry);
  }

  readRequiredXml(entryPath: string): string {
    const xml = this.readOptionalXml(entryPath);
    if (xml === null) {
      throw new FileReaderError('CORRUPT_DOCUMENT', `OOXML 文档缺少必要组件 "${entryPath}"。`);
    }
    return xml;
  }

  private readEntryXml(entry: ZipCentralEntry): string {
    const remainingBudget = DEFAULT_MAX_OOXML_TOTAL_UNCOMPRESSED_BYTES - this.cumulativeBytes;
    if (remainingBudget <= 0 || entry.uncompressedSize > remainingBudget) {
      throw new FileReaderError(
        'ZIP_BOMB_DETECTED',
        `OOXML 文档累计解压体积超过安全上限（${DEFAULT_MAX_OOXML_TOTAL_UNCOMPRESSED_BYTES} 字节）。`,
      );
    }
    const maxSingle = Math.min(DEFAULT_MAX_OOXML_SINGLE_XML_BYTES, remainingBudget);
    const bytes = extractZipEntryBytes(this.buf, entry, maxSingle);
    this.cumulativeBytes += bytes.length;
    const xml = bytes.toString('utf8').replace(/^\uFEFF/, '');
    assertSafeXml(xml, entry.path);
    return xml;
  }
}

function isElement(node: AnyNode): node is Element {
  return node.type === 'tag';
}

function localTag(node: AnyNode): string {
  if (!isElement(node)) return '';
  const colon = node.name.indexOf(':');
  return colon >= 0 ? node.name.slice(colon + 1) : node.name;
}

function getAttr(el: Element, localName: string): string | undefined {
  if (localName in el.attribs) return el.attribs[localName];
  const suffix = `:${localName}`;
  for (const [k, v] of Object.entries(el.attribs)) {
    if (k.endsWith(suffix)) return v;
  }
  return undefined;
}

function parseXmlRootChildren(xml: string): AnyNode[] {
  const $ = load(xml, { xmlMode: true });
  return $.root().contents().toArray();
}

function findElementsByLocalName(nodes: AnyNode[], targetLocalName: string, out: Element[] = []): Element[] {
  for (const node of nodes) {
    if (isElement(node)) {
      if (localTag(node) === targetLocalName) {
        out.push(node);
      }
      if (node.children?.length) {
        findElementsByLocalName(node.children, targetLocalName, out);
      }
    }
  }
  return out;
}

function findFirstChildByLocalName(el: Element, targetLocalName: string): Element | undefined {
  for (const child of el.children || []) {
    if (isElement(child) && localTag(child) === targetLocalName) {
      return child;
    }
  }
  return undefined;
}

function directElementText(el: Element): string {
  let out = '';
  for (const child of el.children || []) {
    if (child.type === 'text' || child.type === 'cdata') {
      out += (child as any).data ?? '';
    } else if (isElement(child)) {
      out += directElementText(child);
    }
  }
  return out;
}

function resolveRelativeOoxmlTarget(basePartPath: string, target: string): string {
  const cleanTarget = target.replace(/\\/g, '/').trim();
  if (cleanTarget.startsWith('/')) {
    return cleanTarget.replace(/^\/+/, '');
  }
  const baseDir = path.posix.dirname(basePartPath);
  return path.posix.normalize(path.posix.join(baseDir, cleanTarget)).replace(/^\/+/, '');
}

function formatMarkdownTable(rows: string[][]): string {
  if (rows.length === 0) return '';
  const colCount = Math.max(1, ...rows.map((r) => r.length));
  if (rows.every((r) => r.every((c) => c.trim() === ''))) return '';

  const escapeCell = (cell: string) =>
    cell
      .replace(/\r\n?/g, '\n')
      .replace(/\n+/g, ' / ')
      .replace(/\|/g, '\\|')
      .replace(/\s+/g, ' ')
      .trim();

  const normalizedRows = rows.map((row) => {
    const padded = Array.from({ length: colCount }, (_, idx) => escapeCell(row[idx] ?? ''));
    return `| ${padded.join(' | ')} |`;
  });

  const separator = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  return [normalizedRows[0], separator, ...normalizedRows.slice(1)].join('\n');
}

// ============================================================================
// 1. PDF Extractor
// ============================================================================

function normalizePageRange(rawStart?: number, rawEnd?: number): { reqStart: number; reqEnd: number } {
  const reqStart = sanitizeInt(rawStart, 1, 1);
  const defaultEnd = Math.min(Number.MAX_SAFE_INTEGER, reqStart + DEFAULT_PAGE_WINDOW - 1);
  const maxAllowedEnd = Math.min(Number.MAX_SAFE_INTEGER, reqStart + MAX_PAGE_WINDOW - 1);
  const reqEnd = sanitizeInt(rawEnd, defaultEnd, reqStart, maxAllowedEnd);
  return { reqStart, reqEnd };
}

async function extractPdf(buf: Buffer, fileName: string, options: InternalExtractOptions): Promise<PdfExtractionResult> {
  const maxChars = sanitizeInt(options.maxChars, DEFAULT_MAX_CHARS, 1);
  const { reqStart, reqEnd } = normalizePageRange(options.pageStart, options.pageEnd);
  const warnings: string[] = [];

  // Pass an isolated Uint8Array copy so PDF.js never detaches a shared Node Buffer pool slab.
  const pdfBytes = new Uint8Array(buf.length);
  buf.copy(pdfBytes);

  let pdf: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    pdf = await getDocumentProxy(pdfBytes, { verbosity: 0 });
  } catch (error: any) {
    throw new FileReaderError('CORRUPT_DOCUMENT', `PDF 解析失败：${error?.message || '文件损坏或受密码保护'}。`);
  }

  try {
    const totalPages = pdf.numPages;
    if (totalPages === 0 || reqStart > totalPages) {
      return {
        ok: true,
        format: 'pdf',
        fileName,
        sizeBytes: buf.length,
        totalPages,
        pageStart: reqStart,
        pageEnd: totalPages === 0 ? 0 : Math.min(reqStart, totalPages),
        pages: [],
        emptyOrScannedPages: [],
        totalExtractedChars: 0,
        hasMore: false,
        nextPage: null,
        warnings,
      };
    }

    const targetEnd = Math.min(reqEnd, totalPages);
    const pages: PdfPageContent[] = [];
    const emptyOrScannedPages: number[] = [];
    let totalExtractedChars = 0;
    let actualEnd = reqStart;

    for (let pageNum = reqStart; pageNum <= targetEnd; pageNum++) {
      const page = await pdf.getPage(pageNum);
      let rawPageText = '';
      try {
        const textContent = await page.getTextContent();
        rawPageText = (textContent.items as Array<{ str?: string; hasEOL?: boolean }>)
          .filter((item) => typeof item.str === 'string')
          .map((item) => item.str! + (item.hasEOL ? '\n' : ''))
          .join('');
      } finally {
        page.cleanup();
      }

      let cleaned = sanitizeDecodedText(rawPageText)
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

      if (pages.length > 0 && totalExtractedChars + cleaned.length > maxChars) {
        break;
      }

      if (pages.length === 0 && cleaned.length > maxChars) {
        cleaned = paginateText(cleaned, 0, maxChars).text;
        warnings.push(`第 ${pageNum} 页单页文本超过 maxChars（${maxChars}），已截断该页尾部。`);
        pages.push({ pageNumber: pageNum, text: cleaned, charCount: cleaned.length });
        totalExtractedChars += cleaned.length;
        actualEnd = pageNum;
        break;
      }

      if (cleaned.length === 0) {
        emptyOrScannedPages.push(pageNum);
      }

      pages.push({ pageNumber: pageNum, text: cleaned, charCount: cleaned.length });
      totalExtractedChars += cleaned.length;
      actualEnd = pageNum;
    }

    if (emptyOrScannedPages.length > 0) {
      warnings.push(`第 ${emptyOrScannedPages.join(', ')} 页未提取到文本层，可能为空白页或扫描图片页。`);
    }

    const hasMore = actualEnd < totalPages;
    const nextPage = hasMore ? actualEnd + 1 : null;

    return {
      ok: true,
      format: 'pdf',
      fileName,
      sizeBytes: buf.length,
      totalPages,
      pageStart: reqStart,
      pageEnd: actualEnd,
      pages,
      emptyOrScannedPages,
      totalExtractedChars,
      hasMore,
      nextPage,
      warnings,
    };
  } finally {
    await pdf.loadingTask.destroy();
  }
}

// ============================================================================
// 2. PPTX Extractor
// ============================================================================

function extractDrawingMlParagraphText(pEl: Element): string {
  let out = '';
  const walk = (node: AnyNode) => {
    if (!isElement(node)) return;
    const tag = localTag(node);
    if (tag === 't') {
      out += directElementText(node);
      return;
    }
    if (tag === 'br') {
      out += '\n';
      return;
    }
    if (tag === 'tab') {
      out += '\t';
      return;
    }
    for (const child of node.children || []) {
      walk(child);
    }
  };
  walk(pEl);
  return sanitizeDecodedText(out).trim();
}

function extractDrawingMlTable(tblEl: Element): string {
  const rows: string[][] = [];
  for (const child of tblEl.children || []) {
    if (!isElement(child) || localTag(child) !== 'tr') continue;
    const cells: string[] = [];
    for (const tc of child.children || []) {
      if (!isElement(tc) || localTag(tc) !== 'tc') continue;
      const paras = findElementsByLocalName(tc.children || [], 'p')
        .map(extractDrawingMlParagraphText)
        .filter(Boolean);
      cells.push(paras.join(' / '));
    }
    if (cells.length > 0) rows.push(cells);
  }
  return formatMarkdownTable(rows);
}

function isIgnoredNotesPlaceholderShape(spEl: Element): boolean {
  const nvSpPr = findFirstChildByLocalName(spEl, 'nvSpPr');
  if (!nvSpPr) return false;
  const nvPr = findFirstChildByLocalName(nvSpPr, 'nvPr');
  if (!nvPr) return false;
  const ph = findFirstChildByLocalName(nvPr, 'ph');
  if (!ph) return false;
  const phType = (getAttr(ph, 'type') || '').toLowerCase();
  return phType === 'sldnum' || phType === 'hdr' || phType === 'ftr' || phType === 'dt';
}

function extractPptxXmlText(xml: string, isNotes: boolean): string {
  const rootNodes = parseXmlRootChildren(xml);
  const blocks: string[] = [];

  const visit = (nodes: AnyNode[]) => {
    for (const node of nodes) {
      if (!isElement(node)) continue;
      const tag = localTag(node);
      if (tag === 'tbl') {
        const mdTable = extractDrawingMlTable(node);
        if (mdTable) blocks.push(mdTable);
        continue;
      }
      if (tag === 'sp') {
        if (isNotes && isIgnoredNotesPlaceholderShape(node)) {
          continue;
        }
        const txBody = findFirstChildByLocalName(node, 'txBody');
        if (txBody) {
          const paras: string[] = [];
          for (const child of txBody.children || []) {
            if (isElement(child) && localTag(child) === 'p') {
              const pText = extractDrawingMlParagraphText(child);
              if (pText) paras.push(pText);
            }
          }
          if (paras.length > 0) blocks.push(paras.join('\n'));
          continue;
        }
      }
      if (tag === 'txBody') {
        const paras: string[] = [];
        for (const child of node.children || []) {
          if (isElement(child) && localTag(child) === 'p') {
            const pText = extractDrawingMlParagraphText(child);
            if (pText) paras.push(pText);
          }
        }
        if (paras.length > 0) blocks.push(paras.join('\n'));
        continue;
      }
      if (node.children?.length) {
        visit(node.children);
      }
    }
  };

  visit(rootNodes);

  // Fallback for synthetic/non-standard slide XML where <a:p> sits directly outside <p:txBody>.
  if (blocks.length === 0) {
    const allParas = findElementsByLocalName(rootNodes, 'p')
      .map(extractDrawingMlParagraphText)
      .filter(Boolean);
    if (allParas.length > 0) {
      return allParas.join('\n');
    }
  }

  return blocks.join('\n\n').trim();
}

function resolveNotesSlidePath(reader: OoxmlArchiveReader, slidePath: string, rawSlideNum: number): string | null {
  const relsPath = `ppt/slides/_rels/slide${rawSlideNum}.xml.rels`;
  const relsXml = reader.readOptionalXml(relsPath);
  if (relsXml) {
    const rels = findElementsByLocalName(parseXmlRootChildren(relsXml), 'Relationship');
    for (const rel of rels) {
      const type = getAttr(rel, 'Type') || '';
      const target = getAttr(rel, 'Target') || '';
      if (type.endsWith('/notesSlide') && target) {
        const resolved = resolveRelativeOoxmlTarget(slidePath, target);
        if (reader.has(resolved)) return resolved;
      }
    }
  }
  const direct = `ppt/notesSlides/notesSlide${rawSlideNum}.xml`;
  return reader.has(direct) ? direct : null;
}

function extractPptx(buf: Buffer, fileName: string, options: InternalExtractOptions): PptxExtractionResult {
  const reader = new OoxmlArchiveReader(buf);
  const maxChars = sanitizeInt(options.maxChars, DEFAULT_MAX_CHARS, 1);
  const { reqStart, reqEnd } = normalizePageRange(options.pageStart, options.pageEnd);
  const warnings: string[] = [];

  const slideFiles = reader.entries
    .map((e) => {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(e.path);
      return m ? { path: e.path, rawNum: Number.parseInt(m[1], 10) } : null;
    })
    .filter((item): item is { path: string; rawNum: number } => item !== null)
    .sort((a, b) => a.rawNum - b.rawNum);

  const totalSlides = slideFiles.length;
  if (totalSlides === 0 || reqStart > totalSlides) {
    return {
      ok: true,
      format: 'pptx',
      fileName,
      sizeBytes: buf.length,
      totalSlides,
      pageStart: reqStart,
      pageEnd: totalSlides === 0 ? 0 : Math.min(reqStart, totalSlides),
      slides: [],
      totalExtractedChars: 0,
      hasMore: false,
      nextPage: null,
      warnings,
    };
  }

  const targetEnd = Math.min(reqEnd, totalSlides);
  const slides: PptxSlideContent[] = [];
  let totalExtractedChars = 0;
  let actualEnd = reqStart;

  for (let idx = reqStart; idx <= targetEnd; idx++) {
    const slideItem = slideFiles[idx - 1];
    const slideXml = reader.readRequiredXml(slideItem.path);
    let text = extractPptxXmlText(slideXml, false);

    let notes = '';
    const notesPath = resolveNotesSlidePath(reader, slideItem.path, slideItem.rawNum);
    if (notesPath) {
      const notesXml = reader.readOptionalXml(notesPath);
      if (notesXml) {
        notes = extractPptxXmlText(notesXml, true);
      }
    }

    const slideChars = text.length + notes.length;
    if (slides.length > 0 && totalExtractedChars + slideChars > maxChars) {
      break;
    }

    if (slides.length === 0 && slideChars > maxChars) {
      if (text.length >= maxChars) {
        text = paginateText(text, 0, maxChars).text;
        notes = '';
      } else {
        notes = paginateText(notes, 0, maxChars - text.length).text;
      }
      warnings.push(`第 ${idx} 页幻灯片文本超过 maxChars（${maxChars}），已截断尾部。`);
      slides.push({ slideNumber: idx, text, notes });
      totalExtractedChars += text.length + notes.length;
      actualEnd = idx;
      break;
    }

    slides.push({ slideNumber: idx, text, notes });
    totalExtractedChars += slideChars;
    actualEnd = idx;
  }

  const hasMore = actualEnd < totalSlides;
  const nextPage = hasMore ? actualEnd + 1 : null;

  return {
    ok: true,
    format: 'pptx',
    fileName,
    sizeBytes: buf.length,
    totalSlides,
    pageStart: reqStart,
    pageEnd: actualEnd,
    slides,
    totalExtractedChars,
    hasMore,
    nextPage,
    warnings,
  };
}

// ============================================================================
// 3. DOCX Extractor
// ============================================================================

function parseDocxHeadingStyles(stylesXml: string | null): Map<string, number> {
  const styleLevels = new Map<string, number>();
  if (!stylesXml) return styleLevels;

  const styles = findElementsByLocalName(parseXmlRootChildren(stylesXml), 'style');
  for (const styleEl of styles) {
    const styleId = getAttr(styleEl, 'styleId');
    if (!styleId) continue;
    const nameEl = findFirstChildByLocalName(styleEl, 'name');
    const styleName = (nameEl ? getAttr(nameEl, 'val') : '') || '';
    const headingMatch = /^(?:heading|标题)\s*([1-6])$/i.exec(styleName.trim());
    if (headingMatch) {
      styleLevels.set(styleId, Number.parseInt(headingMatch[1], 10));
      continue;
    }
    if (/^title$/i.test(styleName.trim())) {
      styleLevels.set(styleId, 1);
      continue;
    }
    const pPr = findFirstChildByLocalName(styleEl, 'pPr');
    if (pPr) {
      const outlineEl = findFirstChildByLocalName(pPr, 'outlineLvl');
      const valStr = outlineEl ? getAttr(outlineEl, 'val') : undefined;
      if (valStr !== undefined) {
        const lvl = Number.parseInt(valStr, 10);
        if (lvl >= 0 && lvl <= 5) {
          styleLevels.set(styleId, lvl + 1);
        }
      }
    }
  }
  return styleLevels;
}

function detectParagraphHeadingOrList(
  pEl: Element,
  styleLevels: Map<string, number>,
): { headingLevel: number | null; listIndent: number | null } {
  const pPr = findFirstChildByLocalName(pEl, 'pPr');
  if (!pPr) return { headingLevel: null, listIndent: null };

  let headingLevel: number | null = null;
  const pStyle = findFirstChildByLocalName(pPr, 'pStyle');
  const styleVal = pStyle ? getAttr(pStyle, 'val')?.trim() : undefined;

  if (styleVal) {
    if (styleLevels.has(styleVal)) {
      headingLevel = styleLevels.get(styleVal)!;
    } else {
      const directMatch = /^(?:heading|标题)\s*([1-6])$/i.exec(styleVal);
      if (directMatch) {
        headingLevel = Number.parseInt(directMatch[1], 10);
      } else if (/^title$/i.test(styleVal)) {
        headingLevel = 1;
      } else if (/^subtitle$/i.test(styleVal)) {
        headingLevel = 2;
      }
    }
  }

  if (headingLevel === null) {
    const outlineEl = findFirstChildByLocalName(pPr, 'outlineLvl');
    const outlineVal = outlineEl ? getAttr(outlineEl, 'val') : undefined;
    if (outlineVal !== undefined) {
      const lvl = Number.parseInt(outlineVal, 10);
      if (lvl >= 0 && lvl <= 5) {
        headingLevel = lvl + 1;
      }
    }
  }

  let listIndent: number | null = null;
  const numPr = findFirstChildByLocalName(pPr, 'numPr');
  if (numPr) {
    const numIdEl = findFirstChildByLocalName(numPr, 'numId');
    const numId = numIdEl ? getAttr(numIdEl, 'val') : undefined;
    if (numId !== '0') {
      const ilvlEl = findFirstChildByLocalName(numPr, 'ilvl');
      const ilvl = Number.parseInt((ilvlEl ? getAttr(ilvlEl, 'val') : '0') || '0', 10);
      listIndent = Number.isFinite(ilvl) && ilvl >= 0 ? Math.min(ilvl, 6) : 0;
    }
  } else if (styleVal && /^list(?:bullet|number|paragraph)?/i.test(styleVal)) {
    listIndent = 0;
  }

  return { headingLevel, listIndent };
}

function extractWordParagraphText(pEl: Element): string {
  let out = '';
  const walk = (node: AnyNode) => {
    if (!isElement(node)) return;
    const tag = localTag(node);
    // Ignore deleted tracked changes and hidden field instruction codes.
    if (tag === 'del' || tag === 'instrText' || tag === 'delText' || tag === 'pPr') {
      return;
    }
    if (tag === 't') {
      out += directElementText(node);
      return;
    }
    if (tag === 'tab') {
      out += '\t';
      return;
    }
    if (tag === 'br' || tag === 'cr') {
      out += '\n';
      return;
    }
    for (const child of node.children || []) {
      walk(child);
    }
  };
  walk(pEl);
  return sanitizeDecodedText(out);
}

function extractWordTable(tblEl: Element): string {
  const rows: string[][] = [];
  const collectRows = (nodes: AnyNode[]) => {
    for (const node of nodes) {
      if (!isElement(node)) continue;
      const tag = localTag(node);
      if (tag === 'tr') {
        const cells: string[] = [];
        const collectCells = (trChildren: AnyNode[]) => {
          for (const child of trChildren) {
            if (!isElement(child)) continue;
            const cTag = localTag(child);
            if (cTag === 'tc') {
              const cellParas: string[] = [];
              for (const tcChild of child.children || []) {
                if (isElement(tcChild) && localTag(tcChild) === 'p') {
                  const t = extractWordParagraphText(tcChild).trim();
                  if (t) cellParas.push(t);
                } else if (isElement(tcChild) && localTag(tcChild) === 'tbl') {
                  const nested = extractWordTable(tcChild);
                  if (nested) cellParas.push(nested);
                }
              }
              cells.push(cellParas.join(' / '));
              const tcPr = findFirstChildByLocalName(child, 'tcPr');
              const gridSpanEl = tcPr ? findFirstChildByLocalName(tcPr, 'gridSpan') : undefined;
              const span = Number.parseInt((gridSpanEl ? getAttr(gridSpanEl, 'val') : '1') || '1', 10);
              if (Number.isFinite(span) && span > 1 && span <= 32) {
                for (let s = 1; s < span; s++) cells.push('');
              }
            } else if (cTag === 'sdt' || cTag === 'sdtContent') {
              collectCells(child.children || []);
            }
          }
        };
        collectCells(node.children || []);
        if (cells.length > 0) rows.push(cells);
      } else if (tag === 'sdt' || tag === 'sdtContent') {
        collectRows(node.children || []);
      }
    }
  };

  collectRows(tblEl.children || []);
  return formatMarkdownTable(rows);
}

function extractDocx(buf: Buffer, fileName: string, options: InternalExtractOptions): DocxExtractionResult {
  const reader = new OoxmlArchiveReader(buf);
  const docXml = reader.readRequiredXml('word/document.xml');
  const stylesXml = reader.readOptionalXml('word/styles.xml');
  const styleLevels = parseDocxHeadingStyles(stylesXml);
  const warnings: string[] = [];

  const rootNodes = parseXmlRootChildren(docXml);
  const bodies = findElementsByLocalName(rootNodes, 'body');
  const startNodes = bodies.length > 0 ? (bodies[0].children || []) : rootNodes;

  const blocks: string[] = [];

  const walkBodyBlocks = (nodes: AnyNode[]) => {
    for (const node of nodes) {
      if (!isElement(node)) continue;
      const tag = localTag(node);
      if (tag === 'p') {
        const rawText = extractWordParagraphText(node).trim();
        if (!rawText) continue;
        const { headingLevel, listIndent } = detectParagraphHeadingOrList(node, styleLevels);
        if (headingLevel !== null) {
          const hashes = '#'.repeat(Math.min(6, Math.max(1, headingLevel)));
          blocks.push(`${hashes} ${rawText.replace(/\n+/g, ' ')}`);
        } else if (listIndent !== null) {
          blocks.push(`${'  '.repeat(listIndent)}- ${rawText}`);
        } else {
          blocks.push(rawText);
        }
      } else if (tag === 'tbl') {
        const tableMd = extractWordTable(node);
        if (tableMd) blocks.push(tableMd);
      } else if (tag === 'sdt' || tag === 'sdtContent' || tag === 'customXml' || tag === 'ins') {
        walkBodyBlocks(node.children || []);
      }
    }
  };

  walkBodyBlocks(startNodes);
  const fullText = blocks.join('\n\n');
  const paged = paginateText(fullText, options.offset, options.maxChars);

  return {
    ok: true,
    format: 'docx',
    fileName,
    sizeBytes: buf.length,
    ...paged,
    warnings,
  };
}

// ============================================================================
// 4. XLSX Extractor
// ============================================================================

const MAX_ALIGNED_XLSX_COLUMNS = 256;

function parseExcelColIndex(cellRef: string | undefined, fallbackCol: number): number {
  if (!cellRef) return fallbackCol;
  let col = 0;
  let foundLetters = false;
  for (let i = 0; i < cellRef.length; i++) {
    const ch = cellRef.charCodeAt(i);
    if (ch >= 65 && ch <= 90) {
      col = col * 26 + (ch - 64);
      foundLetters = true;
    } else if (ch >= 97 && ch <= 122) {
      col = col * 26 + (ch - 96);
      foundLetters = true;
    } else {
      break;
    }
  }
  return foundLetters && col >= 1 ? col - 1 : fallbackCol;
}

function extractRichStringItem(containerEl: Element): string {
  let out = '';
  const walk = (node: AnyNode) => {
    if (!isElement(node)) return;
    const tag = localTag(node);
    // Exclude phonetic furigana/pinyin runs (<rPh>).
    if (tag === 'rPh' || tag === 'phoneticPr') return;
    if (tag === 't') {
      out += directElementText(node);
      return;
    }
    for (const child of node.children || []) {
      walk(child);
    }
  };
  walk(containerEl);
  return sanitizeDecodedText(out);
}

function parseSharedStrings(sharedXml: string | null): string[] {
  if (!sharedXml) return [];
  const items = findElementsByLocalName(parseXmlRootChildren(sharedXml), 'si');
  return items.map(extractRichStringItem);
}

function resolveWorkbookSheets(reader: OoxmlArchiveReader): Array<{ name: string; path: string }> {
  const wbXml = reader.readOptionalXml('xl/workbook.xml');
  const relsXml = reader.readOptionalXml('xl/_rels/workbook.xml.rels');

  const relMap = new Map<string, string>();
  if (relsXml) {
    const rels = findElementsByLocalName(parseXmlRootChildren(relsXml), 'Relationship');
    for (const rel of rels) {
      const id = getAttr(rel, 'Id');
      const target = getAttr(rel, 'Target');
      if (id && target) {
        relMap.set(id, resolveRelativeOoxmlTarget('xl/workbook.xml', target));
      }
    }
  }

  const resolved: Array<{ name: string; path: string }> = [];
  if (wbXml) {
    const sheetEls = findElementsByLocalName(parseXmlRootChildren(wbXml), 'sheet');
    sheetEls.forEach((sheetEl, index) => {
      const name = getAttr(sheetEl, 'name') || `Sheet${index + 1}`;
      const rId = getAttr(sheetEl, 'id');
      const sheetId = getAttr(sheetEl, 'sheetId');
      let targetPath = (rId && relMap.get(rId)) || '';
      if (!targetPath || !reader.has(targetPath)) {
        const byOrder = `xl/worksheets/sheet${index + 1}.xml`;
        const bySheetId = sheetId ? `xl/worksheets/sheet${sheetId}.xml` : '';
        if (reader.has(byOrder)) targetPath = byOrder;
        else if (bySheetId && reader.has(bySheetId)) targetPath = bySheetId;
      }
      if (targetPath && reader.has(targetPath)) {
        resolved.push({ name, path: targetPath });
      }
    });
  }

  if (resolved.length > 0) return resolved;

  return reader.entries
    .map((e) => {
      const m = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(e.path);
      return m ? { name: `Sheet${m[1]}`, path: e.path, num: Number.parseInt(m[1], 10) } : null;
    })
    .filter((x): x is { name: string; path: string; num: number } => x !== null)
    .sort((a, b) => a.num - b.num)
    .map(({ name, path: p }) => ({ name, path: p }));
}

function extractWorksheetCellValue(cEl: Element, sharedStrings: string[]): string {
  const cellType = (getAttr(cEl, 't') || '').trim();
  if (cellType === 'inlineStr') {
    const isEl = findFirstChildByLocalName(cEl, 'is');
    return isEl ? extractRichStringItem(isEl).trim() : '';
  }

  const vEl = findFirstChildByLocalName(cEl, 'v');
  const rawVal = vEl ? directElementText(vEl).trim() : '';

  if (cellType === 's') {
    const idx = Number.parseInt(rawVal, 10);
    return Number.isFinite(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx].trim() : '';
  }
  if (cellType === 'b') {
    if (rawVal === '1' || /^true$/i.test(rawVal)) return 'TRUE';
    if (rawVal === '0' || /^false$/i.test(rawVal)) return 'FALSE';
    return rawVal;
  }
  if (rawVal !== '') {
    return sanitizeDecodedText(rawVal);
  }

  const fEl = findFirstChildByLocalName(cEl, 'f');
  if (fEl) {
    const formula = directElementText(fEl).trim();
    if (formula) return `=${sanitizeDecodedText(formula)}`;
  }
  return '';
}

function extractXlsx(buf: Buffer, fileName: string, options: InternalExtractOptions): XlsxExtractionResult {
  const reader = new OoxmlArchiveReader(buf);
  const sharedStrings = parseSharedStrings(reader.readOptionalXml('xl/sharedStrings.xml'));
  const sheetDefs = resolveWorkbookSheets(reader);
  const warnings: string[] = [];

  const sheetNames = sheetDefs.map((s) => s.name);
  const sheets: XlsxSheetSummary[] = [];
  const sections: string[] = [];
  let warnedWideColumns = false;

  for (const sheetDef of sheetDefs) {
    const xml = reader.readOptionalXml(sheetDef.path);
    if (!xml) continue;
    const rowEls = findElementsByLocalName(parseXmlRootChildren(xml), 'row');
    const parsedRows: Array<Map<number, string>> = [];
    let maxColIndex = -1;

    for (const rowEl of rowEls) {
      const rowMap = new Map<number, string>();
      let nextCol = 0;
      for (const child of rowEl.children || []) {
        if (!isElement(child) || localTag(child) !== 'c') continue;
        const ref = getAttr(child, 'r');
        const colIdx = parseExcelColIndex(ref, nextCol);
        nextCol = colIdx + 1;
        const val = extractWorksheetCellValue(child, sharedStrings);
        if (val !== '') {
          if (colIdx < MAX_ALIGNED_XLSX_COLUMNS) {
            rowMap.set(colIdx, val);
            if (colIdx > maxColIndex) maxColIndex = colIdx;
          } else {
            const overflowIdx = MAX_ALIGNED_XLSX_COLUMNS - 1;
            const label = ref ? `[${ref}] ${val}` : val;
            rowMap.set(overflowIdx, rowMap.has(overflowIdx) ? `${rowMap.get(overflowIdx)}; ${label}` : label);
            if (overflowIdx > maxColIndex) maxColIndex = overflowIdx;
            if (!warnedWideColumns) {
              warnings.push(`工作表含有超过 ${MAX_ALIGNED_XLSX_COLUMNS} 列的超宽稀疏单元格，已折叠显示尾部列。`);
              warnedWideColumns = true;
            }
          }
        }
      }
      if (rowMap.size > 0) {
        parsedRows.push(rowMap);
      }
    }

    const colCount = maxColIndex >= 0 ? maxColIndex + 1 : 0;
    sheets.push({ name: sheetDef.name, rowCount: parsedRows.length, columnCount: colCount });

    if (parsedRows.length === 0 || colCount === 0) {
      sections.push(`## Sheet: ${sheetDef.name}\n\n（空工作表）`);
      continue;
    }

    const tableMatrix = parsedRows.map((rowMap) =>
      Array.from({ length: colCount }, (_, col) => rowMap.get(col) ?? ''),
    );
    sections.push(`## Sheet: ${sheetDef.name}\n\n${formatMarkdownTable(tableMatrix)}`);
  }

  const fullText = sections.join('\n\n');
  const paged = paginateText(fullText, options.offset, options.maxChars);

  return {
    ok: true,
    format: 'xlsx',
    fileName,
    sizeBytes: buf.length,
    sheetNames,
    sheets,
    ...paged,
    warnings,
  };
}

// ============================================================================
// 5. IPYNB Extractor
// ============================================================================

const INLINE_BASE64_IMAGE_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{64,}/g;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

function joinJupyterLines(value: unknown): string {
  if (typeof value === 'string') return sanitizeDecodedText(value);
  if (Array.isArray(value)) {
    const strs = value.filter((item): item is string => typeof item === 'string');
    if (strs.length === 0) return '';
    const hasLineEndings = strs.some((s) => s.includes('\n') || s.includes('\r'));
    const joined = hasLineEndings ? strs.join('') : strs.join('\n');
    return sanitizeDecodedText(joined);
  }
  return '';
}

function extractIpynb(buf: Buffer, fileName: string, options: InternalExtractOptions): IpynbExtractionResult {
  const warnings: string[] = [];
  let rawJson = buf.toString('utf8').replace(/^\uFEFF/, '');
  let parsed: any;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error: any) {
    throw new FileReaderError('CORRUPT_DOCUMENT', `Jupyter Notebook JSON 解析失败：${error?.message || '语法错误'}。`);
  }
  rawJson = ''; // Release raw JSON string reference early.

  const rawCells: any[] = Array.isArray(parsed?.cells)
    ? parsed.cells
    : Array.isArray(parsed?.worksheets)
      ? parsed.worksheets.flatMap((ws: any) => (Array.isArray(ws?.cells) ? ws.cells : []))
      : [];

  if (!Array.isArray(parsed?.cells) && !Array.isArray(parsed?.worksheets)) {
    throw new FileReaderError('CORRUPT_DOCUMENT', 'JSON 文件缺少有效的 Jupyter Notebook cells 结构。');
  }

  const kernelLang =
    (typeof parsed?.metadata?.kernelspec?.language === 'string' && parsed.metadata.kernelspec.language.trim()) ||
    (typeof parsed?.metadata?.language_info?.name === 'string' && parsed.metadata.language_info.name.trim()) ||
    '';

  let omittedImageCount = 0;
  const cellBlocks: string[] = [];

  rawCells.forEach((cell, idx) => {
    const cellNum = idx + 1;
    const cellType = String(cell?.cell_type || 'unknown').toLowerCase();
    let source = joinJupyterLines(cell?.source ?? cell?.input).replace(INLINE_BASE64_IMAGE_RE, () => {
      omittedImageCount++;
      return '[图像输出已省略]';
    });

    if (cell?.attachments && typeof cell.attachments === 'object') {
      for (const att of Object.values(cell.attachments) as any[]) {
        if (att && typeof att === 'object' && Object.keys(att).some((k) => k.toLowerCase().startsWith('image/'))) {
          // Strip markdown `attachment:xxx` reference notes cleanly without dumping Base64 payloads.
          omittedImageCount++;
          source += (source.endsWith('\n') || !source ? '' : '\n') + '[图像输出已省略]';
        }
      }
    }

    if (cellType === 'markdown' || cellType === 'heading') {
      const headingPrefix = cellType === 'heading' ? '#'.repeat(Math.min(6, Math.max(1, Number(cell?.level) || 1))) + ' ' : '';
      cellBlocks.push(`### Cell ${cellNum} [Markdown]\n${headingPrefix}${source.trim()}`);
      return;
    }

    if (cellType === 'code') {
      const parts: string[] = [`### Cell ${cellNum} [Code]`, `\`\`\`${kernelLang}\n${source.replace(/\n$/, '')}\n\`\`\``];
      const outputs: any[] = Array.isArray(cell?.outputs) ? cell.outputs : [];
      const renderedOutputs: string[] = [];

      for (const out of outputs) {
        const outType = String(out?.output_type || '');
        if (outType === 'stream') {
          const streamText = joinJupyterLines(out?.text).replace(ANSI_ESCAPE_RE, '').trimEnd();
          if (streamText) renderedOutputs.push(streamText);
          continue;
        }

        if (outType === 'error') {
          const traceback = Array.isArray(out?.traceback)
            ? out.traceback.map((line: unknown) => String(line).replace(ANSI_ESCAPE_RE, '')).join('\n')
            : `${out?.ename || 'Error'}: ${out?.evalue || ''}`;
          const cleanedTb = sanitizeDecodedText(traceback).trimEnd();
          if (cleanedTb) renderedOutputs.push(cleanedTb);
          continue;
        }

        if (outType === 'execute_result' || outType === 'display_data') {
          const dataObj = out?.data;
          if (!dataObj || typeof dataObj !== 'object') continue;
          const mimeKeys = Object.keys(dataObj);
          const hasImage = mimeKeys.some((k) => k.toLowerCase().startsWith('image/'));

          if ('text/plain' in dataObj) {
            const plain = joinJupyterLines(dataObj['text/plain']).replace(INLINE_BASE64_IMAGE_RE, '[图像输出已省略]').trim();
            if (plain) renderedOutputs.push(plain);
          } else if ('text/markdown' in dataObj) {
            const md = joinJupyterLines(dataObj['text/markdown']).replace(INLINE_BASE64_IMAGE_RE, '[图像输出已省略]').trim();
            if (md) renderedOutputs.push(md);
          } else if ('text/latex' in dataObj) {
            const latex = joinJupyterLines(dataObj['text/latex']).trim();
            if (latex) renderedOutputs.push(latex);
          }

          if (hasImage) {
            omittedImageCount++;
            renderedOutputs.push('[图像输出已省略]');
          }
        }
      }

      if (renderedOutputs.length > 0) {
        parts.push(`Output:\n${renderedOutputs.join('\n')}`);
      }
      cellBlocks.push(parts.join('\n'));
      return;
    }

    cellBlocks.push(`### Cell ${cellNum} [Raw]\n${source.trim()}`);
  });

  const fullText = cellBlocks.join('\n\n');
  const paged = paginateText(fullText, options.offset, options.maxChars);

  return {
    ok: true,
    format: 'ipynb',
    fileName,
    sizeBytes: buf.length,
    totalCells: rawCells.length,
    omittedImageCount,
    ...paged,
    warnings,
  };
}

// ============================================================================
// 6. ZIP Extractor (Directory Listing + On-Demand Single-Entry Recursive Read)
// ============================================================================

async function extractZip(buf: Buffer, fileName: string, options: InternalExtractOptions): Promise<FileExtractionResult> {
  const depth = options._recursionDepth ?? 0;
  const maxZipEntries = sanitizeInt(options.maxZipEntries, DEFAULT_MAX_ZIP_ENTRIES, 1);
  const entries = parseZipCentralDirectory(buf, maxZipEntries);
  const warnings: string[] = [];

  if (!options.archiveEntry) {
    const listLimit = sanitizeInt(options.maxZipListEntries, DEFAULT_ZIP_LIST_LIMIT, 1);
    const sliced = entries.slice(0, listLimit).map((e): ZipEntryInfo => ({
      path: e.path,
      isDirectory: e.isDirectory,
      compressedBytes: e.compressedSize,
      uncompressedBytes: e.uncompressedSize,
      ...(e.flags & 0x0001 ? { encrypted: true } : {}),
    }));
    const truncated = entries.length > sliced.length;
    if (truncated) {
      warnings.push(`压缩包共 ${entries.length} 个条目，当前仅列出前 ${sliced.length} 项。`);
    }
    return {
      ok: true,
      format: 'zip',
      fileName,
      sizeBytes: buf.length,
      totalEntries: entries.length,
      truncated,
      entries: sliced,
      warnings,
    };
  }

  if (depth >= MAX_ARCHIVE_RECURSION_DEPTH) {
    throw new FileReaderError(
      'ARCHIVE_RECURSION_LIMIT',
      `嵌套压缩包递归层数超过安全上限（${MAX_ARCHIVE_RECURSION_DEPTH} 层）。`,
    );
  }

  const { normalized: targetPath, unsafe } = normalizeZipPath(options.archiveEntry);
  if (unsafe || !targetPath) {
    throw new FileReaderError('PATH_TRAVERSAL', `archiveEntry "${options.archiveEntry}" 包含非法路径。`);
  }

  const matched =
    entries.find((e) => e.path === targetPath) ??
    entries.find((e) => e.path.toLowerCase() === targetPath.toLowerCase());

  if (!matched) {
    throw new FileReaderError('ARCHIVE_ENTRY_NOT_FOUND', `压缩包内未找到目标条目 "${targetPath}"。`);
  }
  if (matched.isDirectory) {
    throw new FileReaderError('ARCHIVE_ENTRY_IS_DIRECTORY', `压缩包内目标条目 "${matched.path}" 是目录而非文件。`);
  }

  const maxArchiveEntryBytes = sanitizeInt(options.maxArchiveEntryBytes, DEFAULT_MAX_ARCHIVE_ENTRY_BYTES, 1);
  const explicitMaxBytes =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : undefined;
  const guessedInnerFormat = detectFormatFromMetadataOnly(matched.path);
  const effectiveEntryLimit = Math.min(
    maxArchiveEntryBytes,
    explicitMaxBytes ?? Number.MAX_SAFE_INTEGER,
    guessedInnerFormat === 'image' ? resolveSizeLimitBytes('image', options) : Number.MAX_SAFE_INTEGER,
  );

  if (matched.uncompressedSize > effectiveEntryLimit) {
    return {
      ok: false,
      exceededLimit: true,
      errorCode: 'ARCHIVE_ENTRY_TOO_LARGE',
      format: 'too_large',
      fileName: matched.path,
      detectedFormat: guessedInnerFormat,
      sizeBytes: matched.uncompressedSize,
      limitBytes: effectiveEntryLimit,
      message: `压缩包内目标文件 "${matched.path}" 解压后大小（${matched.uncompressedSize} 字节）超出解析上限（${effectiveEntryLimit} 字节）。`,
    };
  }

  const entryBytes = extractZipEntryBytes(buf, matched, effectiveEntryLimit);
  return extractFileContentInternal(entryBytes, {
    ...options,
    fileName: matched.path,
    mimeType: undefined,
    archiveEntry: undefined,
    maxBytes: explicitMaxBytes,
    maxDocumentBytes: Math.min(
      maxArchiveEntryBytes,
      resolveSizeLimitBytes('pdf', { maxDocumentBytes: options.maxDocumentBytes }),
    ),
    _recursionDepth: depth + 1,
  });
}

// ============================================================================
// 7. Plain Text Extractor & 8. Image Extractor
// ============================================================================

function extractTextFile(buf: Buffer, fileName: string, options: InternalExtractOptions): TextExtractionResult | UnsupportedFileResult {
  const allowLegacy = hasKnownTextName(fileName, options.mimeType);
  const decoded = tryDecodeTextBuffer(buf, allowLegacy);
  if (!decoded) {
    return {
      ok: false,
      exceededLimit: false,
      errorCode: 'UNSUPPORTED_FORMAT',
      format: 'unsupported',
      fileName,
      detectedFormat: 'unsupported',
      mimeType: options.mimeType,
      sizeBytes: buf.length,
      message: `文件 "${fileName}" 含有空字节或非有效文本编码字节序列，已拒绝按纯文本输出以防二进制乱码注入。`,
    };
  }

  const paged = paginateText(decoded.text, options.offset, options.maxChars);
  return {
    ok: true,
    format: 'text',
    fileName,
    sizeBytes: buf.length,
    encoding: decoded.encoding,
    ...paged,
    warnings: [],
  };
}

function extractImage(buf: Buffer, fileName: string, options: InternalExtractOptions): ImageExtractionResult | UnsupportedFileResult {
  const magicMime = detectImageMagic(buf);
  if (!magicMime) {
    return {
      ok: false,
      exceededLimit: false,
      errorCode: 'UNSUPPORTED_FORMAT',
      format: 'unsupported',
      fileName,
      detectedFormat: 'unsupported',
      mimeType: options.mimeType,
      sizeBytes: buf.length,
      message: `文件 "${fileName}" 文件头不是受支持的 PNG/JPEG/WebP/GIF 图像格式。`,
    };
  }

  return {
    ok: true,
    format: 'image',
    fileName,
    mimeType: magicMime,
    base64: buf.toString('base64'),
    sizeBytes: buf.length,
    warnings: [],
  };
}

// ============================================================================
// Main Public Entry Points
// ============================================================================

export async function extractFileContent(input: ExtractFileInput): Promise<FileExtractionResult>;
export async function extractFileContent(
  data: Buffer | Uint8Array,
  options?: ExtractFileOptions,
): Promise<FileExtractionResult>;
export async function extractFileContent(
  dataOrInput: Buffer | Uint8Array | ExtractFileInput,
  maybeOptions?: ExtractFileOptions,
): Promise<FileExtractionResult> {
  if (dataOrInput instanceof Uint8Array || Buffer.isBuffer(dataOrInput)) {
    return extractFileContentInternal(toBufferView(dataOrInput), maybeOptions ?? {});
  }
  const { data, ...rest } = dataOrInput;
  return extractFileContentInternal(toBufferView(data), rest);
}

async function extractFileContentInternal(
  buf: Buffer,
  options: InternalExtractOptions,
): Promise<FileExtractionResult> {
  const fileName = options.fileName || 'unnamed';
  const detectedFormat = detectFileFormat({
    data: buf,
    fileName: options.fileName,
    mimeType: options.mimeType,
  });

  const sizeExceeded = checkFileSizeLimit({
    sizeBytes: buf.length,
    fileName,
    mimeType: options.mimeType,
    detectedFormat,
    errorCode: (options._recursionDepth ?? 0) > 0 ? 'ARCHIVE_ENTRY_TOO_LARGE' : 'FILE_TOO_LARGE',
    maxBytes: options.maxBytes,
    maxDocumentBytes: options.maxDocumentBytes,
    maxImageBytes: options.maxImageBytes,
  });
  if (sizeExceeded) {
    return sizeExceeded;
  }

  switch (detectedFormat) {
    case 'pdf':
      return extractPdf(buf, fileName, options);
    case 'pptx':
      return extractPptx(buf, fileName, options);
    case 'docx':
      return extractDocx(buf, fileName, options);
    case 'xlsx':
      return extractXlsx(buf, fileName, options);
    case 'ipynb':
      return extractIpynb(buf, fileName, options);
    case 'zip':
      return extractZip(buf, fileName, options);
    case 'image':
      return extractImage(buf, fileName, options);
    case 'text':
      return extractTextFile(buf, fileName, options);
    case 'unsupported': {
      const specificReason = isKnownUnsupportedBinaryMagic(buf);
      return {
        ok: false,
        exceededLimit: false,
        errorCode: 'UNSUPPORTED_FORMAT',
        format: 'unsupported',
        fileName,
        detectedFormat: 'unsupported',
        mimeType: options.mimeType,
        sizeBytes: buf.length,
        message: specificReason || `暂不支持提取该文件格式（文件名："${fileName}"${options.mimeType ? `，MIME：${options.mimeType}` : ''}）。`,
      };
    }
  }
}

export async function extractFileFromPath(
  filePath: string,
  options: ExtractFileOptions = {},
): Promise<FileExtractionResult> {
  const fileName = options.fileName ?? path.basename(filePath);
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) {
    throw new FileReaderError('NOT_A_FILE', `目标路径 "${fileName}" 不是常规文件，无法提取内容。`);
  }
  const maxPossibleBytes = Math.max(
    resolveSizeLimitBytes('pdf', options),
    resolveSizeLimitBytes('image', options),
  );

  // Guard before reading huge local files into memory.
  if (stat.size > maxPossibleBytes) {
    const handle = await fs.open(filePath, 'r');
    let headBuf: Buffer;
    try {
      const probeLen = Math.min(stat.size, 65536);
      headBuf = Buffer.alloc(probeLen);
      await handle.read(headBuf, 0, probeLen, 0);
    } finally {
      await handle.close();
    }
    const detectedFormat = detectFileFormat({
      data: headBuf,
      fileName,
      mimeType: options.mimeType,
    });
    const limitCheck = checkFileSizeLimit({
      sizeBytes: stat.size,
      fileName,
      mimeType: options.mimeType,
      detectedFormat,
      maxBytes: options.maxBytes,
      maxDocumentBytes: options.maxDocumentBytes,
      maxImageBytes: options.maxImageBytes,
    });
    if (limitCheck) return limitCheck;
  }

  const buf = await fs.readFile(filePath);
  return extractFileContentInternal(buf, { ...options, fileName });
}
