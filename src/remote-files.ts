import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Blackboard, cachedCatalog, cachedCourses, looksLikeLogin } from './blackboard.js';
import { matchCourses, resolveCourse } from './api.js';
import { bootId, config, getDataDir, hash, readJson, writeJson } from './store.js';
import { withSerial } from './concurrency.js';
import {
  checkFileSizeLimit,
  detectFileFormat,
  extractFileContent,
  resolveSizeLimitBytes,
  type ExtractFileOptions,
  type FileExtractionResult,
} from './file-reader.js';
import { LoginRequired, type Catalog, type Course, type ProbedFileMetadata } from './types.js';

export const EPHEMERAL_CACHE_MAX_BYTES = 200 * 1024 * 1024; // 200 MiB

const ATTACHMENT_TOKEN_PREFIX = 'att1';
const FORBIDDEN_PATH_PATTERN =
  /(?:takeTest|launchAssessment|uploadAssignment|blti|launchPlacement|dwr_open|\.dwr\b|\/login\b|\/logout\b|\/execute\/)/i;

const memorySecretCache = new Map<string, string>();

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

  if (FORBIDDEN_PATH_PATTERN.test(decodedPath) || FORBIDDEN_PATH_PATTERN.test(u.search)) {
    return false;
  }

  if (
    /^\/bbcswebdav\/.+/i.test(decodedPath) ||
    /^\/cs\/files\/.+/i.test(decodedPath) ||
    /^\/courses\/1\/.+/i.test(decodedPath)
  ) {
    return true;
  }

  if (/^\/webapps\/assignment\/download$/i.test(decodedPath)) {
    return (
      u.searchParams.has('course_id') &&
      u.searchParams.has('file_id') &&
      !u.searchParams.has('action')
    );
  }

  return false;
}

function deriveHmacKey(rawSecret: string): Buffer {
  return crypto
    .createHmac('sha256', 'cuhksz-bb-attachment-ref:v1')
    .update(rawSecret, 'utf8')
    .digest();
}

async function getAttachmentHmacKey(): Promise<Buffer> {
  const envSecret = process.env.STORAGE_ENCRYPTION_SECRET;
  if (envSecret && envSecret.length > 0) {
    return deriveHmacKey(`env:${envSecret}`);
  }

  const dir = getDataDir();
  const cfgPath = path.join(dir, 'config.json');
  const cachedHex = memorySecretCache.get(dir);
  if (cachedHex) {
    const exists = await fs.stat(cfgPath).then(
      () => true,
      () => false,
    );
    if (exists) {
      return deriveHmacKey(`local:${cachedHex}`);
    }
    memorySecretCache.delete(dir);
  }

  return withSerial(`attachment-secret:${dir}`, async () => {
    const rawCfg = await readJson<Record<string, unknown> | undefined>(cfgPath, undefined);
    const existing = rawCfg?.attachmentSecret;
    if (typeof existing === 'string' && /^[0-9a-f]{64}$/i.test(existing)) {
      memorySecretCache.set(dir, existing);
      return deriveHmacKey(`local:${existing}`);
    }

    const generated = crypto.randomBytes(32).toString('hex');
    const baseCfg = await config();
    await writeJson(cfgPath, {
      ...baseCfg,
      ...(rawCfg ?? {}),
      attachmentSecret: generated,
    });
    memorySecretCache.set(dir, generated);
    return deriveHmacKey(`local:${generated}`);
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

  // Clean orphan .bin files that have no .meta.json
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

    // 1. Pre-flight 302 + HEAD metadata probe (never downloads full body)
    const probed: ProbedFileMetadata = await client.probeFile(targetUrl);
    if (!isAllowedAttachmentUrl(probed.finalUrl, client.baseUrl)) {
      throw new Error('文件重定向目标不在允许的同源只读附件白名单内。');
    }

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

    const hardStreamCap = Math.max(
      resolveSizeLimitBytes('pdf', options),
      resolveSizeLimitBytes('image', options),
    );

    if (!fileBuffer) {
      const downloadOutcome = await client.withSession(async () => {
        const conditionalHeaders: Record<string, string> = {};
        if (existingCache) {
          if (existingCache.meta.etag) {
            conditionalHeaders['If-None-Match'] = existingCache.meta.etag;
          } else if (existingCache.meta.lastModified) {
            conditionalHeaders['If-Modified-Since'] = existingCache.meta.lastModified;
          }
        }

        const baseOrigin = new URL(client.baseUrl).origin;
        const streamRes = await client.http.getStream(targetUrl, {
          headers: conditionalHeaders,
          maxRedirects: 10,
          timeout: 120_000,
          requireRedirectLocation: true,
          beforeRedirect: nextUrl => {
            if (/\/webapps\/login|\/cas\/login|\/adfs\//i.test(nextUrl.pathname + nextUrl.search)) {
              throw new LoginRequired();
            }
            if (nextUrl.origin !== baseOrigin || !isAllowedAttachmentUrl(nextUrl.href, client.baseUrl)) {
              throw new Error('文件下载跳转到不允许的地址，已中止读取。');
            }
          },
        });

        if (streamRes.status === 401) {
          await streamRes.cancel();
          throw new LoginRequired();
        }
        if (streamRes.status === 403) {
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
          await streamRes.cancel();
          throw new Error(`读取远程文件失败（HTTP ${streamRes.status}）。`);
        }

        const respMimeRaw = streamRes.headers.get('content-type');
        const respMime = respMimeRaw ? respMimeRaw.split(';')[0].trim().toLowerCase() || null : null;
        const respEtag = streamRes.headers.get('etag') || finalEtag;
        const respLastModified = streamRes.headers.get('last-modified') || finalLastModified;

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
            if (totalRead > hardStreamCap) {
              await reader.cancel().catch(() => {});
              const headSample = Buffer.concat(
                chunks,
                Math.min(65_536, totalRead - chunk.length),
              );
              const detected = detectFileFormat({
                data: headSample.length > 0 ? headSample : chunk.subarray(0, Math.min(65_536, chunk.length)),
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
          (/type\s*=\s*["']password["']/i.test(headText) && (respMime === 'text/html' || !respMime))
        ) {
          throw new LoginRequired();
        }
        if (respMime === 'text/html' && !/\.html?$/i.test(effectiveFileName)) {
          throw new Error('文件链接返回了 HTML 页面而非目标附件，已拒绝解析。');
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
