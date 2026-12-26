import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Blackboard, cachedCatalog, cachedCourses, looksLikeLogin } from './blackboard.js';
import { matchCourses, resolveCourse } from './api.js';
import { extractDispositionFileName } from './http.js';
import { nativeId } from './native.js';
import { sessionLock } from './session.js';
import { bootId, getDataDir, hash, readJson, writeJson } from './store.js';
import { withSerial } from './concurrency.js';
import {
  checkFileSizeLimit,
  detectFileFormat,
  extractFileContent,
  resolveSizeLimitBytes,
  type DetectedFileFormat,
  type ExtractFileOptions,
  type FileExtractionResult,
} from './file-reader.js';
import { LoginRequired, type Catalog, type Course, type ProbedFileMetadata } from './types.js';

export const EPHEMERAL_CACHE_MAX_BYTES = 200 * 1024 * 1024; // 200 MiB

const ATTACHMENT_TOKEN_PREFIX = 'att1';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_ASSIGNMENT_DOWNLOAD_KEYS = new Set([
  'course_id',
  'attempt_id',
  'file_id',
  'fileName',
  'content_id',
]);

const memorySecretCache = new Map<string, { secret: string; persisted: boolean }>();

export interface AttachmentRefClaims {
  v: 1;
  u: string;
  c?: string;
  n?: string;
}

export interface VerifiedAttachmentRef {
  url: string;
  courseId?: string;
  fileName?: string;
}

export interface RemoteFileMetadataSummary {
  url: string;
  finalUrl: string;
  resolvedFileName: string;
  mimeType: string | null;
  sizeBytes: number | null;
  etag: string | null;
  lastModified: string | null;
}

export interface MultiAttachmentSelectionOption {
  attachmentIndex: number;
  resourceId: string;
  name: string;
  url: string;
  attachmentRef: string | null;
}

export interface MultiAttachmentSelectionGuide {
  ok: false;
  requiresSelection: true;
  errorCode: 'MULTIPLE_ATTACHMENTS_SELECT_ONE';
  course: Course;
  resourceId: string;
  resourceName: string;
  attachmentCount: number;
  attachments: MultiAttachmentSelectionOption[];
  message: string;
}

export type ReadRemoteFileSuccessOrLimit = FileExtractionResult & {
  cacheHit: boolean;
  fetchedAt: string;
  sourceUrl: string;
  courseId?: string;
  resourceId?: string;
  metadata: RemoteFileMetadataSummary;
};

export type ReadRemoteFileResult = ReadRemoteFileSuccessOrLimit | MultiAttachmentSelectionGuide;

export interface ReadRemoteFileOptions extends Omit<ExtractFileOptions, 'fileName' | 'mimeType'> {
  courseId?: string;
  resourceId?: string;
  attachmentIndex?: number;
  attachmentRef?: string;
  refresh?: boolean;
  maxCacheBytes?: number;
}

function isLoginUrlTarget(url: URL, baseUrl: string): boolean {
  return (
    /\/webapps\/login|\/cas\/login|\/adfs\//i.test(url.pathname + url.search) ||
    looksLikeLogin('', url.href, baseUrl)
  );
}

export function isAllowedAttachmentUrl(targetUrl: string, baseUrl: string): boolean {
  let u: URL;
  let base: URL;
  try {
    base = new URL(baseUrl);
    u = new URL(targetUrl);
  } catch {
    return false;
  }

  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
    return false;
  }
  if (u.origin !== base.origin) {
    return false;
  }
  if (u.pathname.includes('\\') || u.pathname.includes('\0')) {
    return false;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(u.pathname);
  } catch {
    return false;
  }

  if (decodedPath.includes('\\') || decodedPath.includes('\0')) {
    return false;
  }

  for (const segment of u.pathname.split('/')) {
    if (!segment) {
      continue;
    }
    try {
      const once = decodeURIComponent(segment);
      const twice = once.includes('%') ? decodeURIComponent(once) : once;
      if (once === '.' || once === '..' || twice === '.' || twice === '..') {
        return false;
      }
    } catch {
      return false;
    }
  }

  // 1. Static file storage trees outside /webapps/ (WebDAV & Content System files)
  if (
    /^\/bbcswebdav\/.+/i.test(decodedPath) ||
    /^\/cs\/files\/.+/i.test(decodedPath) ||
    /^\/courses\/1\/.+/i.test(decodedPath)
  ) {
    return true;
  }

  // 2. Under /webapps/, strictly allow only the exact read-only submission file download endpoint
  //    with an explicit query-parameter key allowlist (prevents action=... mutations while allowing arbitrary fileName values).
  if (decodedPath === '/webapps/assignment/download') {
    for (const paramKey of u.searchParams.keys()) {
      if (!ALLOWED_ASSIGNMENT_DOWNLOAD_KEYS.has(paramKey)) {
        return false;
      }
    }
    for (const singleKey of ['course_id', 'attempt_id', 'file_id', 'fileName', 'content_id']) {
      if (u.searchParams.getAll(singleKey).length > 1) {
        return false;
      }
    }
    const courseId = u.searchParams.get('course_id') || '';
    const fileId = u.searchParams.get('file_id') || '';
    return nativeId.test(courseId) && fileId.trim().length > 0;
  }

  return false;
}

function deriveHmacKey(rawSecret: string): Buffer {
  return crypto
    .createHmac('sha256', 'cuhksz-bb-attachment-ref:v1')
    .update(rawSecret, 'utf8')
    .digest();
}

const ATTACHMENT_SECRET_FILE = 'attachment-secret.json';

interface PersistedAttachmentSecret {
  secret?: unknown;
}

async function getAttachmentHmacKey(): Promise<Buffer> {
  const envSecret = process.env.STORAGE_ENCRYPTION_SECRET;
  if (envSecret && envSecret.length > 0) {
    return deriveHmacKey(`env:${envSecret}`);
  }

  const dir = getDataDir();
  const secretPath = path.join(dir, ATTACHMENT_SECRET_FILE);
  const cached = memorySecretCache.get(dir);
  if (cached?.persisted) {
    const secretExists = await fs.stat(secretPath).then(
      () => true,
      () => false,
    );
    if (secretExists) {
      return deriveHmacKey(`local:${cached.secret}`);
    }
  }

  return withSerial(`attachment-secret:${dir}`, async () => {
    const existingDisk = await readJson<PersistedAttachmentSecret | undefined>(
      secretPath,
      undefined,
    );
    if (
      typeof existingDisk?.secret === 'string' &&
      /^[0-9a-f]{64}$/i.test(existingDisk.secret)
    ) {
      memorySecretCache.set(dir, { secret: existingDisk.secret, persisted: true });
      return deriveHmacKey(`local:${existingDisk.secret}`);
    }

    const release = await sessionLock('attachment-secret', 5_000);
    try {
      const rechecked = await readJson<PersistedAttachmentSecret | undefined>(
        secretPath,
        undefined,
      );
      if (
        typeof rechecked?.secret === 'string' &&
        /^[0-9a-f]{64}$/i.test(rechecked.secret)
      ) {
        memorySecretCache.set(dir, { secret: rechecked.secret, persisted: true });
        return deriveHmacKey(`local:${rechecked.secret}`);
      }

      // Migrate legacy config.json attachmentSecret if present, without creating or modifying config.json.
      const cfgPath = path.join(dir, 'config.json');
      const rawCfg = await readJson<Record<string, unknown> | undefined>(cfgPath, undefined);
      const legacySecret =
        typeof rawCfg?.attachmentSecret === 'string' &&
        /^[0-9a-f]{64}$/i.test(rawCfg.attachmentSecret)
          ? rawCfg.attachmentSecret
          : undefined;

      const generated =
        legacySecret ??
        memorySecretCache.get(dir)?.secret ??
        crypto.randomBytes(32).toString('hex');

      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await writeJson(secretPath, { secret: generated });
      await fs.chmod(secretPath, 0o600).catch(() => {});

      memorySecretCache.set(dir, { secret: generated, persisted: true });
      return deriveHmacKey(`local:${generated}`);
    } finally {
      await release();
    }
  });
}

export async function signAttachmentRef(
  targetUrl: string,
  baseUrl: string,
  meta: { courseId?: string; fileName?: string } = {},
): Promise<string> {
  const resolved = new URL(targetUrl, baseUrl).href;
  if (!isAllowedAttachmentUrl(resolved, baseUrl)) {
    throw new Error('目标地址不在允许的同源只读附件路径白名单内，拒绝签发 attachmentRef。');
  }
  const claims: AttachmentRefClaims = {
    v: 1,
    u: resolved,
    ...(meta.courseId ? { c: meta.courseId } : {}),
    ...(meta.fileName ? { n: meta.fileName } : {}),
  };
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const hmacKey = await getAttachmentHmacKey();
  const mac = crypto
    .createHmac('sha256', hmacKey)
    .update(`${ATTACHMENT_TOKEN_PREFIX}.${payloadB64}`, 'utf8')
    .digest('base64url');
  return `${ATTACHMENT_TOKEN_PREFIX}.${payloadB64}.${mac}`;
}

export async function createAttachmentRef(
  targetUrl: string,
  baseUrl: string,
  meta: { courseId?: string; fileName?: string } = {},
): Promise<string | null> {
  let resolved: string;
  try {
    resolved = new URL(targetUrl, baseUrl).href;
  } catch {
    return null;
  }
  if (!isAllowedAttachmentUrl(resolved, baseUrl)) {
    return null;
  }
  return signAttachmentRef(resolved, baseUrl, meta);
}

export async function verifyAttachmentRef(
  token: string,
  expectedBaseUrl: string,
): Promise<VerifiedAttachmentRef> {
  if (typeof token !== 'string' || token.length < 16 || token.length > 8192) {
    throw new Error('无效的 attachmentRef 令牌格式。');
  }
  const match = token.match(/^att1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/);
  if (!match) {
    throw new Error('无效的 attachmentRef 令牌格式。');
  }

  const [, payloadB64, sigB64] = match;
  const hmacKey = await getAttachmentHmacKey();
  const expectedMac = crypto
    .createHmac('sha256', hmacKey)
    .update(`${ATTACHMENT_TOKEN_PREFIX}.${payloadB64}`, 'utf8')
    .digest();
  const providedMac = Buffer.from(sigB64, 'base64url');

  if (
    providedMac.length !== expectedMac.length ||
    !crypto.timingSafeEqual(providedMac, expectedMac)
  ) {
    throw new Error('attachmentRef 签名校验失败，拒绝访问未授权地址。');
  }

  let claims: AttachmentRefClaims;
  try {
    claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    throw new Error('attachmentRef 载荷损坏。');
  }

  if (!claims || claims.v !== 1 || typeof claims.u !== 'string') {
    throw new Error('attachmentRef 载荷版本不受支持。');
  }

  if (!isAllowedAttachmentUrl(claims.u, expectedBaseUrl)) {
    throw new Error('attachmentRef 指向的地址不在当前实例允许的同源只读文件白名单内。');
  }

  return {
    url: claims.u,
    ...(typeof claims.c === 'string' ? { courseId: claims.c } : {}),
    ...(typeof claims.n === 'string' ? { fileName: claims.n } : {}),
  };
}

function extractUrlPathFileName(targetUrl: string): string | null {
  try {
    const u = new URL(targetUrl);
    const segments = u.pathname.split('/').filter(Boolean);
    if (segments.length === 0) {
      return null;
    }
    const last = segments[segments.length - 1];
    try {
      return decodeURIComponent(last).normalize('NFC').trim() || null;
    } catch {
      return last.normalize('NFC').trim() || null;
    }
  } catch {
    return null;
  }
}

function parseSizeFromProbeHeaders(status: number, headers: Headers): number | null {
  if (status === 206 || status === 416) {
    const contentRange = headers.get('content-range');
    const totalMatch = contentRange?.match(/\bbytes\s+(?:\d+-\d+|\*)\/(\d+)\b/i);
    if (totalMatch) {
      const total = Number(totalMatch[1]);
      return Number.isSafeInteger(total) && total >= 0 ? total : null;
    }
  }
  if (headers.get('content-encoding')) {
    return null;
  }
  const contentLength = headers.get('content-length');
  if (!contentLength || !/^\d+$/.test(contentLength.trim())) {
    return null;
  }
  const parsed = Number(contentLength.trim());
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Hop-by-hop pre-flight metadata probe that strictly validates every redirect target against
 * isLoginUrlTarget and isAllowedAttachmentUrl BEFORE issuing any HEAD or Range request to that hop.
 */
async function probeAllowedAttachment(
  client: Blackboard,
  initialTargetUrl: string,
  options: { maxRedirects?: number; timeoutMs?: number } = {},
): Promise<ProbedFileMetadata> {
  const maxRedirects = options.maxRedirects ?? 10;
  const timeoutMs = options.timeoutMs ?? 20_000;

  return client.withSession(async () => {
    const deadline = Date.now() + timeoutMs;
    const initialUrl = new URL(initialTargetUrl, client.baseUrl);
    let currentUrl = initialUrl;
    let redirected = false;

    for (let hop = 0; ; hop++) {
      if (isLoginUrlTarget(currentUrl, client.baseUrl)) {
        throw new LoginRequired();
      }
      if (!isAllowedAttachmentUrl(currentUrl.href, client.baseUrl)) {
        throw new Error('文件探测目标不在允许的同源只读附件白名单内，已在请求前阻断。');
      }

      const remainingMs = Math.max(1, deadline - Date.now());
      if (Date.now() >= deadline) {
        throw new Error('探测文件元数据超时。');
      }

      const headRes = await client.http.requestSingleHop(currentUrl.href, {
        method: 'HEAD',
        timeout: remainingMs,
      });
      let status = headRes.status();
      let responseHeaders = headRes.rawHeaders();
      await headRes.dispose();

      if (status === 405 || status === 501) {
        const rangeRemainingMs = Math.max(1, deadline - Date.now());
        if (Date.now() >= deadline) {
          throw new Error('探测文件元数据超时。');
        }
        const rangeAbort = new AbortController();
        const rangeRes = await client.http.getStream(currentUrl.href, {
          maxRedirects: 0,
          timeout: rangeRemainingMs,
          headers: { Range: 'bytes=0-0' },
          signal: rangeAbort.signal,
        });
        status = rangeRes.status;
        responseHeaders = rangeRes.headers;
        if (status === 200 || REDIRECT_STATUSES.has(status)) {
          // Server ignored Range and started streaming body (or returned redirect); abort socket first so cancel never blocks.
          rangeAbort.abort();
        }
        await rangeRes.cancel();
      }

      if (REDIRECT_STATUSES.has(status)) {
        const location = responseHeaders.get('location');
        if (!location) {
          throw new Error('文件探测重定向缺少 Location 目标。');
        }
        if (hop >= maxRedirects) {
          throw new Error(`文件探测重定向次数超过上限（${maxRedirects} 跳）。`);
        }
        const nextUrl = new URL(location, currentUrl);
        if (isLoginUrlTarget(nextUrl, client.baseUrl)) {
          throw new LoginRequired();
        }
        if (!isAllowedAttachmentUrl(nextUrl.href, client.baseUrl)) {
          throw new Error('文件地址重定向到非只读附件白名单路径，已在跟随前阻断。');
        }
        redirected = true;
        currentUrl = nextUrl;
        continue;
      }

      if (status === 401) {
        throw new LoginRequired();
      }
      if (status === 403) {
        throw new Error('服务器拒绝访问该文件（HTTP 403）。');
      }
      if (status !== 200 && status !== 206 && status !== 416) {
        throw new Error(`探测文件元数据失败（HTTP ${status}）。`);
      }

      const rawMime = responseHeaders.get('content-type');
      const mimeType = rawMime ? rawMime.split(';')[0].trim().toLowerCase() || null : null;
      const fileName =
        extractDispositionFileName(responseHeaders.get('content-disposition')) ??
        extractUrlPathFileName(currentUrl.href);
      const sizeBytes = parseSizeFromProbeHeaders(status, responseHeaders);
      const etag = responseHeaders.get('etag') || null;
      const lastModified = responseHeaders.get('last-modified') || null;

      client.markValid();
      return {
        url: initialUrl.href,
        finalUrl: currentUrl.href,
        redirected,
        fileName,
        mimeType,
        sizeBytes,
        etag,
        lastModified,
      };
    }
  });
}

interface EphemeralCacheEntryMeta {
  url: string;
  finalUrl: string;
  fileName: string;
  mimeType: string | null;
  sizeBytes: number;
  etag: string | null;
  lastModified: string | null;
  lastAccessedMs: number;
  cachedAt: string;
}

function getEphemeralCacheDir(): string {
  return path.join(getDataDir(), 'ephemeral-cache');
}

function chooseEffectiveFileName(
  probedFileName: string | null,
  hintFileName?: string,
): string {
  if (probedFileName && hintFileName) {
    const probedExt = path.posix.extname(probedFileName.replace(/\\/g, '/'));
    const hintExt = path.posix.extname(hintFileName.replace(/\\/g, '/'));
    if (!probedExt && hintExt) {
      return hintFileName;
    }
  }
  return probedFileName || hintFileName || 'unnamed';
}

async function readCacheHitIfValid(
  cacheKey: string,
): Promise<{ meta: EphemeralCacheEntryMeta; binPath: string } | null> {
  const cacheDir = getEphemeralCacheDir();
  const metaPath = path.join(cacheDir, `${cacheKey}.meta.json`);
  const binPath = path.join(cacheDir, `${cacheKey}.bin`);
  const meta = await readJson<EphemeralCacheEntryMeta | undefined>(metaPath, undefined);
  if (!meta) {
    return null;
  }
  const stat = await fs.stat(binPath).catch(() => undefined);
  if (!stat || !stat.isFile() || stat.size !== meta.sizeBytes) {
    return null;
  }
  return { meta, binPath };
}

async function touchCacheEntry(
  cacheKey: string,
  meta: EphemeralCacheEntryMeta,
): Promise<void> {
  const cacheDir = getEphemeralCacheDir();
  const metaPath = path.join(cacheDir, `${cacheKey}.meta.json`);
  await withSerial(`ephemeral-cache:${cacheDir}`, async () => {
    const updated: EphemeralCacheEntryMeta = {
      ...meta,
      lastAccessedMs: Date.now(),
    };
    await writeJson(metaPath, updated).catch(() => {});
  });
}

async function evictEphemeralCacheLocked(
  cacheDir: string,
  maxCacheBytes: number,
  protectedKey?: string,
): Promise<void> {
  const entries = await fs.readdir(cacheDir, { withFileTypes: true }).catch(() => []);
  const metas: Array<{
    key: string;
    metaPath: string;
    binPath: string;
    sizeBytes: number;
    lastAccessedMs: number;
  }> = [];
  const validKeys = new Set<string>();

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    if (entry.name.endsWith('.part') && !entry.name.includes(`.${bootId}.`)) {
      await fs.unlink(path.join(cacheDir, entry.name)).catch(() => {});
      continue;
    }
    if (!entry.name.endsWith('.meta.json')) {
      continue;
    }
    const entryKey = entry.name.slice(0, -'.meta.json'.length);
    const metaPath = path.join(cacheDir, entry.name);
    const binPath = path.join(cacheDir, `${entryKey}.bin`);
    const meta = await readJson<EphemeralCacheEntryMeta | undefined>(metaPath, undefined).catch(
      () => undefined,
    );
    const binStat = await fs.stat(binPath).catch(() => undefined);
    if (!meta || !binStat || !binStat.isFile()) {
      await fs.unlink(metaPath).catch(() => {});
      await fs.unlink(binPath).catch(() => {});
      continue;
    }
    validKeys.add(entryKey);
    metas.push({
      key: entryKey,
      metaPath,
      binPath,
      sizeBytes: binStat.size,
      lastAccessedMs:
        typeof meta.lastAccessedMs === 'number' && Number.isFinite(meta.lastAccessedMs)
          ? meta.lastAccessedMs
          : 0,
    });
  }

  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.bin')) {
      const entryKey = entry.name.slice(0, -'.bin'.length);
      if (!validKeys.has(entryKey)) {
        await fs.unlink(path.join(cacheDir, entry.name)).catch(() => {});
      }
    }
  }

  let totalBytes = metas.reduce((sum, item) => sum + item.sizeBytes, 0);
  if (totalBytes <= maxCacheBytes) {
    return;
  }

  metas.sort((a, b) => {
    if (a.key === protectedKey && b.key !== protectedKey) return 1;
    if (b.key === protectedKey && a.key !== protectedKey) return -1;
    return a.lastAccessedMs - b.lastAccessedMs;
  });

  for (const victim of metas) {
    if (totalBytes <= maxCacheBytes) {
      break;
    }
    await fs.unlink(victim.binPath).catch(() => {});
    await fs.unlink(victim.metaPath).catch(() => {});
    totalBytes -= victim.sizeBytes;
  }
}

async function resolveCatalogForRemoteRead(
  client: Blackboard,
  courseInput: string,
  refresh?: boolean,
): Promise<Catalog> {
  if (!refresh) {
    const known = matchCourses(await cachedCourses(), courseInput);
    if (known.length > 1) {
      throw new Error('课程代码对应多个学期，请使用课程 ID。');
    }
    if (known.length === 1) {
      const cached = await cachedCatalog(known[0].id);
      if (cached) {
        return cached;
      }
    } else if (/^_\d+_\d+$/.test(courseInput)) {
      const cached = await cachedCatalog(courseInput);
      if (cached) {
        return cached;
      }
    }
  }
  const course = await resolveCourse(client, courseInput);
  return client.scan(course);
}

export async function readRemoteFileContent(
  options: ReadRemoteFileOptions,
): Promise<ReadRemoteFileResult> {
  const hasRef = Boolean(options.attachmentRef);
  const hasResource = Boolean(options.courseId && options.resourceId);
  if (!hasRef && !hasResource) {
    throw new Error('需要提供 attachmentRef，或同时提供 courseId 与 resourceId。');
  }

  const maxCacheBytes =
    typeof options.maxCacheBytes === 'number' &&
    Number.isFinite(options.maxCacheBytes) &&
    options.maxCacheBytes >= 0
      ? Math.floor(options.maxCacheBytes)
      : EPHEMERAL_CACHE_MAX_BYTES;

  const client = await Blackboard.open();
  try {
    let targetUrl: string;
    let hintFileName: string | undefined;
    let resolvedCourseId: string | undefined;
    let resolvedResourceId: string | undefined;

    if (options.attachmentRef) {
      const verified = await verifyAttachmentRef(options.attachmentRef, client.baseUrl);
      targetUrl = verified.url;
      hintFileName = verified.fileName;
      resolvedCourseId = verified.courseId ?? options.courseId;
      resolvedResourceId = options.resourceId;
    } else {
      const catalog = await resolveCatalogForRemoteRead(
        client,
        options.courseId!,
        options.refresh,
      );
      resolvedCourseId = catalog.course.id;
      const resource = catalog.resources.find(r => r.id === options.resourceId);
      if (!resource) {
        throw new Error(
          catalog.warnings.length
            ? 'Content 扫描不完整，未找到目标资源。'
            : '未找到指定资源，请使用 refresh=true 或重新运行 list_resources。',
        );
      }

      if (resource.kind === 'file') {
        targetUrl = resource.downloadUrl || resource.url;
        hintFileName = resource.name;
        resolvedResourceId = resource.id;
      } else {
        const fileChildren = catalog.resources.filter(
          r => r.parentId === resource.id && r.kind === 'file',
        );
        if (fileChildren.length === 0) {
          throw new Error(
            resource.kind === 'page'
              ? '该资源是纯文本条目且不包含可提取的文件附件，请使用 get_resource 读取正文。'
              : '该资源不包含可读取的托管文件附件。',
          );
        }

        if (options.attachmentIndex === undefined && fileChildren.length > 1) {
          const attachments = await Promise.all(
            fileChildren.map(async (child, idx) => ({
              attachmentIndex: idx,
              resourceId: child.id,
              name: child.name,
              url: child.downloadUrl || child.url,
              attachmentRef: await createAttachmentRef(
                child.downloadUrl || child.url,
                client.baseUrl,
                { courseId: catalog.course.id, fileName: child.name },
              ),
            })),
          );
          return {
            ok: false,
            requiresSelection: true,
            errorCode: 'MULTIPLE_ATTACHMENTS_SELECT_ONE',
            course: catalog.course,
            resourceId: resource.id,
            resourceName: resource.name,
            attachmentCount: fileChildren.length,
            attachments,
            message: `资源 "${resource.name}" 含有 ${fileChildren.length} 个文件附件，请指定 attachmentIndex（0 至 ${fileChildren.length - 1}）或传入对应 attachmentRef。`,
          };
        }

        const chosenIndex = options.attachmentIndex ?? 0;
        if (
          !Number.isInteger(chosenIndex) ||
          chosenIndex < 0 ||
          chosenIndex >= fileChildren.length
        ) {
          throw new Error(
            `attachmentIndex 超出范围（有效范围：0 至 ${fileChildren.length - 1}）。`,
          );
        }
        const selected = fileChildren[chosenIndex];
        targetUrl = selected.downloadUrl || selected.url;
        hintFileName = selected.name;
        resolvedResourceId = selected.id;
      }
    }

    if (!isAllowedAttachmentUrl(targetUrl, client.baseUrl)) {
      throw new Error('目标文件地址不在允许的同源只读附件白名单内。');
    }

    // 1. Hop-by-hop guarded 302 + HEAD metadata probe (validates allowlist BEFORE requesting each hop)
    const probed: ProbedFileMetadata = await probeAllowedAttachment(client, targetUrl);

    const effectiveFileName = chooseEffectiveFileName(probed.fileName, hintFileName);
    const effectiveMimeType = probed.mimeType ?? undefined;

    // 2. Enforce checkFileSizeLimit BEFORE pulling any response body stream
    if (probed.sizeBytes !== null) {
      const tooLarge = checkFileSizeLimit({
        sizeBytes: probed.sizeBytes,
        fileName: effectiveFileName,
        mimeType: effectiveMimeType,
        maxBytes: options.maxBytes,
        maxDocumentBytes: options.maxDocumentBytes,
        maxImageBytes: options.maxImageBytes,
      });
      if (tooLarge) {
        return {
          ...tooLarge,
          cacheHit: false,
          fetchedAt: new Date().toISOString(),
          sourceUrl: targetUrl,
          ...(resolvedCourseId ? { courseId: resolvedCourseId } : {}),
          ...(resolvedResourceId ? { resourceId: resolvedResourceId } : {}),
          metadata: {
            url: targetUrl,
            finalUrl: probed.finalUrl,
            resolvedFileName: effectiveFileName,
            mimeType: probed.mimeType,
            sizeBytes: probed.sizeBytes,
            etag: probed.etag,
            lastModified: probed.lastModified,
          },
        };
      }
    }

    // 3. Ephemeral LRU cache check + conditional ETag/Last-Modified download
    const cacheKey = hash(targetUrl).slice(0, 32);
    const existingCache = maxCacheBytes > 0 ? await readCacheHitIfValid(cacheKey) : null;

    let fileBuffer: Buffer | undefined;
    let cacheHit = false;
    let finalEtag = probed.etag;
    let finalLastModified = probed.lastModified;
    let finalMime = probed.mimeType;
    let finalUrl = probed.finalUrl;

    const headValidatorMatchesCache =
      existingCache !== null &&
      existingCache.meta.finalUrl === probed.finalUrl &&
      ((Boolean(probed.etag) &&
        Boolean(existingCache.meta.etag) &&
        probed.etag === existingCache.meta.etag) ||
        (!probed.etag &&
          Boolean(probed.lastModified) &&
          Boolean(existingCache.meta.lastModified) &&
          probed.lastModified === existingCache.meta.lastModified));

    if (headValidatorMatchesCache && existingCache) {
      const cacheDir = getEphemeralCacheDir();
      fileBuffer = await withSerial(`ephemeral-cache:${cacheDir}`, () =>
        fs.readFile(existingCache.binPath).catch(() => undefined),
      );
      if (fileBuffer && fileBuffer.length === existingCache.meta.sizeBytes) {
        cacheHit = true;
        await touchCacheEntry(cacheKey, existingCache.meta);
      } else {
        fileBuffer = undefined;
      }
    }

    const initialMaxStreamCap = Math.max(
      resolveSizeLimitBytes('pdf', options),
      resolveSizeLimitBytes('image', options),
    );

    if (!fileBuffer) {
      const downloadOutcome = await client.withSession(async () => {
        const conditionalHeaders: Record<string, string> = {};
        if (existingCache && existingCache.meta.finalUrl === probed.finalUrl) {
          if (existingCache.meta.etag) {
            conditionalHeaders['If-None-Match'] = existingCache.meta.etag;
          } else if (existingCache.meta.lastModified) {
            conditionalHeaders['If-Modified-Since'] = existingCache.meta.lastModified;
          }
        }

        const baseOrigin = new URL(client.baseUrl).origin;
        const streamAbort = new AbortController();
        const streamRes = await client.http.getStream(targetUrl, {
          headers: conditionalHeaders,
          maxRedirects: 10,
          timeout: 120_000,
          signal: streamAbort.signal,
          requireRedirectLocation: true,
          beforeRedirect: nextUrl => {
            if (isLoginUrlTarget(nextUrl, client.baseUrl)) {
              throw new LoginRequired();
            }
            if (
              nextUrl.origin !== baseOrigin ||
              !isAllowedAttachmentUrl(nextUrl.href, client.baseUrl)
            ) {
              throw new Error('文件下载跳转到不允许的地址，已中止读取。');
            }
          },
        });

        if (streamRes.status === 401) {
          streamAbort.abort();
          await streamRes.cancel();
          throw new LoginRequired();
        }
        if (streamRes.status === 403) {
          streamAbort.abort();
          await streamRes.cancel();
          throw new Error('服务器拒绝访问该文件（HTTP 403）。');
        }
        if (streamRes.status === 304 && existingCache) {
          await streamRes.cancel();
          const cacheDir = getEphemeralCacheDir();
          const cachedBuf = await withSerial(`ephemeral-cache:${cacheDir}`, () =>
            fs.readFile(existingCache.binPath).catch(() => undefined),
          );
          if (cachedBuf && cachedBuf.length === existingCache.meta.sizeBytes) {
            client.markValid();
            await touchCacheEntry(cacheKey, existingCache.meta);
            return { kind: 'not_modified' as const, buffer: cachedBuf };
          }
          throw new Error('远端返回 304 Not Modified，但临时缓存已失效，请重试。');
        }
        if (!streamRes.ok || !streamRes.stream) {
          streamAbort.abort();
          await streamRes.cancel();
          throw new Error(`读取远程文件失败（HTTP ${streamRes.status}）。`);
        }

        const respMimeRaw = streamRes.headers.get('content-type');
        const respMime = respMimeRaw ? respMimeRaw.split(';')[0].trim().toLowerCase() || null : null;
        const respEtag = streamRes.headers.get('etag') || finalEtag;
        const respLastModified = streamRes.headers.get('last-modified') || finalLastModified;

        // Tighten byte cap dynamically as soon as header Magic Bytes (>= 16 bytes) reveal the real format
        // (e.g., tightening from 40 MiB down to 5 MiB immediately when PNG/JPEG/GIF/WebP signature arrives).
        let activeStreamCap = initialMaxStreamCap;
        let sniffedFormat: DetectedFileFormat | null = null;
        let headerSample = Buffer.alloc(0);

        const chunks: Buffer[] = [];
        let totalRead = 0;
        const reader = streamRes.stream.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            totalRead += chunk.length;

            if (headerSample.length < 4096) {
              const take = Math.min(chunk.length, 4096 - headerSample.length);
              headerSample = Buffer.concat([headerSample, chunk.subarray(0, take)]);
            }
            if (sniffedFormat === null && headerSample.length >= 16) {
              sniffedFormat = detectFileFormat({
                data: headerSample,
                fileName: effectiveFileName,
                mimeType: respMime ?? effectiveMimeType,
              });
              activeStreamCap = resolveSizeLimitBytes(sniffedFormat, options);
            }

            if (totalRead > activeStreamCap) {
              streamAbort.abort();
              await reader.cancel().catch(() => {});
              const detected =
                sniffedFormat ??
                detectFileFormat({
                  data: headerSample,
                  fileName: effectiveFileName,
                  mimeType: respMime ?? effectiveMimeType,
                });
              const exceeded = checkFileSizeLimit({
                sizeBytes: totalRead,
                fileName: effectiveFileName,
                mimeType: respMime ?? effectiveMimeType,
                detectedFormat: detected,
                maxBytes: options.maxBytes,
                maxDocumentBytes: options.maxDocumentBytes,
                maxImageBytes: options.maxImageBytes,
              });
              if (exceeded) {
                return {
                  kind: 'too_large' as const,
                  exceeded,
                  mimeType: respMime,
                  etag: respEtag,
                  lastModified: respLastModified,
                  url: streamRes.url,
                };
              }
            }
            chunks.push(chunk);
          }
        } finally {
          reader.releaseLock();
        }

        const fullBuf = Buffer.concat(chunks, totalRead);
        const headText = fullBuf.subarray(0, Math.min(fullBuf.length, 32_768)).toString('utf8');
        if (
          looksLikeLogin(headText, streamRes.url, client.baseUrl) ||
          (/type\s*=\s*["']password["']/i.test(headText) &&
            (respMime === 'text/html' || !respMime))
        ) {
          throw new LoginRequired();
        }
        if (respMime === 'text/html' && !/\.html?$/i.test(effectiveFileName)) {
          throw new Error('文件链接返回了 HTML 页面而非目标附件，已拒绝解析。');
        }

        // Final format + size verification before writing to ephemeral-cache
        const verifiedFormat = detectFileFormat({
          data: fullBuf,
          fileName: effectiveFileName,
          mimeType: respMime ?? effectiveMimeType,
        });
        const postDownloadExceeded = checkFileSizeLimit({
          sizeBytes: fullBuf.length,
          fileName: effectiveFileName,
          mimeType: respMime ?? effectiveMimeType,
          detectedFormat: verifiedFormat,
          maxBytes: options.maxBytes,
          maxDocumentBytes: options.maxDocumentBytes,
          maxImageBytes: options.maxImageBytes,
        });
        if (postDownloadExceeded) {
          return {
            kind: 'too_large' as const,
            exceeded: postDownloadExceeded,
            mimeType: respMime,
            etag: respEtag,
            lastModified: respLastModified,
            url: streamRes.url,
          };
        }

        client.markValid();
        return {
          kind: 'downloaded' as const,
          buffer: fullBuf,
          mimeType: respMime,
          etag: respEtag,
          lastModified: respLastModified,
          url: streamRes.url,
        };
      });

      if (downloadOutcome.kind === 'too_large') {
        return {
          ...downloadOutcome.exceeded,
          cacheHit: false,
          fetchedAt: new Date().toISOString(),
          sourceUrl: targetUrl,
          ...(resolvedCourseId ? { courseId: resolvedCourseId } : {}),
          ...(resolvedResourceId ? { resourceId: resolvedResourceId } : {}),
          metadata: {
            url: targetUrl,
            finalUrl: downloadOutcome.url,
            resolvedFileName: effectiveFileName,
            mimeType: downloadOutcome.mimeType ?? finalMime,
            sizeBytes: downloadOutcome.exceeded.sizeBytes,
            etag: downloadOutcome.etag,
            lastModified: downloadOutcome.lastModified,
          },
        };
      }

      if (downloadOutcome.kind === 'not_modified') {
        fileBuffer = downloadOutcome.buffer;
        cacheHit = true;
      } else {
        fileBuffer = downloadOutcome.buffer;
        finalMime = downloadOutcome.mimeType ?? finalMime;
        finalEtag = downloadOutcome.etag;
        finalLastModified = downloadOutcome.lastModified;
        finalUrl = downloadOutcome.url;

        // Store in bounded ephemeral-cache if within maxCacheBytes (non-fatal on transient fs errors)
        const cacheDir = getEphemeralCacheDir();
        await withSerial(`ephemeral-cache:${cacheDir}`, async () => {
          if (maxCacheBytes <= 0) {
            return;
          }
          await fs.mkdir(cacheDir, { recursive: true });
          if (fileBuffer!.length <= maxCacheBytes) {
            const tempPart = path.join(
              cacheDir,
              `${cacheKey}.${bootId}.${crypto.randomUUID()}.part`,
            );
            const binPath = path.join(cacheDir, `${cacheKey}.bin`);
            const metaPath = path.join(cacheDir, `${cacheKey}.meta.json`);
            try {
              await fs.writeFile(tempPart, fileBuffer!, { mode: 0o600 });
              await fs.rename(tempPart, binPath);
              const entryMeta: EphemeralCacheEntryMeta = {
                url: targetUrl,
                finalUrl,
                fileName: effectiveFileName,
                mimeType: finalMime,
                sizeBytes: fileBuffer!.length,
                etag: finalEtag,
                lastModified: finalLastModified,
                lastAccessedMs: Date.now(),
                cachedAt: new Date().toISOString(),
              };
              await writeJson(metaPath, entryMeta);
            } finally {
              await fs.unlink(tempPart).catch(() => {});
            }
            await evictEphemeralCacheLocked(cacheDir, maxCacheBytes, cacheKey);
          } else {
            await evictEphemeralCacheLocked(cacheDir, maxCacheBytes);
          }
        }).catch(() => {});
      }
    }

    // 4. Serialized in-memory extraction via withSerial('file-extract', ...)
    const extraction = await withSerial('file-extract', async () =>
      extractFileContent(fileBuffer!, {
        fileName: effectiveFileName,
        mimeType: finalMime ?? undefined,
        pageStart: options.pageStart,
        pageEnd: options.pageEnd,
        offset: options.offset,
        maxChars: options.maxChars,
        archiveEntry: options.archiveEntry,
        maxBytes: options.maxBytes,
        maxDocumentBytes: options.maxDocumentBytes,
        maxImageBytes: options.maxImageBytes,
        maxArchiveEntryBytes: options.maxArchiveEntryBytes,
        maxZipListEntries: options.maxZipListEntries,
        maxZipEntries: options.maxZipEntries,
      }),
    );

    return {
      ...extraction,
      cacheHit,
      fetchedAt: new Date().toISOString(),
      sourceUrl: targetUrl,
      ...(resolvedCourseId ? { courseId: resolvedCourseId } : {}),
      ...(resolvedResourceId ? { resourceId: resolvedResourceId } : {}),
      metadata: {
        url: targetUrl,
        finalUrl,
        resolvedFileName: effectiveFileName,
        mimeType: finalMime,
        sizeBytes: fileBuffer.length,
        etag: finalEtag,
        lastModified: finalLastModified,
      },
    };
  } finally {
    await client.close();
  }
}
