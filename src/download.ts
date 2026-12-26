import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Blackboard } from './blackboard.js';
import {
  assertAllowedDownloadPath,
  config,
  getDataDir,
  hash,
  inside,
  key,
  readJson,
  safeName,
  writeJson,
} from './store.js';
import {
  LoginRequired,
  type Catalog,
  type Course,
  type ItemResult,
  type Receipt,
  type Resource,
} from './types.js';
import { withSerial } from './concurrency.js';
import { DEFAULT_USER_AGENT, type HttpStreamResponse } from './http.js';

export async function fileHash(file: string): Promise<string | undefined> {
  try {
    const h = crypto.createHash('sha256');
    for await (const chunk of createReadStream(file)) {
      h.update(chunk);
    }
    return h.digest('hex');
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

export function dispositionName(value: string | null): string | undefined {
  if (!value) {
    return undefined;
  }
  const encoded = value.match(/filename\*\s*=\s*(?:UTF-8'[^']*')?([^;]+)/i)?.[1];
  if (encoded) {
    try {
      return safeName(decodeURIComponent(encoded.trim().replace(/^"|"$/g, '')));
    } catch {
      // Fall back to standard filename parameter below.
    }
  }
  const plain = value.match(/filename\s*=\s*(?:"((?:\\.|[^"])*)"|([^;]+))/i);
  return plain ? safeName((plain[1] || plain[2]).trim()) : undefined;
}

export async function courseDirectory(course: Course): Promise<string> {
  const cfg = await config();
  const dir =
    cfg.courseDirectories[course.id] ||
    cfg.courseDirectories[course.code] ||
    path.join(
      cfg.downloadRoot,
      safeName(course.term || 'Unspecified-Term'),
      `${safeName(course.code)}${course.id}`,
    );
  await assertAllowedDownloadPath(dir);
  return dir;
}

// Reject symlinks/junctions within a destination tree, including dangling links,
// and enforce BB_ALLOWED_DOWNLOAD_ROOTS sandbox when configured.
export async function ensureDirectory(root: string, dir: string): Promise<void> {
  await withSerial('directories', async () => {
    inside(root, path.relative(root, dir));
    await assertAllowedDownloadPath(root);
    await assertAllowedDownloadPath(dir);

    const resolvedDir = path.resolve(dir);
    let cursor = path.parse(resolvedDir).root;
    const segments = resolvedDir
      .slice(cursor.length)
      .split(path.sep)
      .filter(Boolean);

    for (const part of segments) {
      cursor = path.join(cursor, part);
      const stat = await fs.lstat(cursor).catch((error: any) => {
        if (error.code !== 'ENOENT') {
          throw error;
        }
        return undefined;
      });
      if (stat?.isSymbolicLink()) {
        throw new Error('目标目录包含符号链接或 junction，请选择普通文件夹。');
      }
      if (!stat) {
        await fs.mkdir(cursor);
      } else if (!stat.isDirectory()) {
        throw new Error('目标路径不是文件夹');
      }
    }

    // Final realpath check after directory creation to guard against race/mount escapes.
    await assertAllowedDownloadPath(resolvedDir);
  });
}

export function selectedResources(catalog: Catalog, ids?: string[]): Resource[] {
  if (!ids?.length) {
    return catalog.resources.filter(r => r.kind !== 'folder' || Boolean(r.body));
  }
  for (const id of ids) {
    if (!catalog.resources.some(r => r.id === id)) {
      throw new Error(`找不到资源 ${id}，请刷新资源列表。`);
    }
  }
  const selected = new Set(ids);
  let changed = true;
  while (changed) {
    changed = false;
    for (const r of catalog.resources) {
      if (r.parentId && selected.has(r.parentId) && !selected.has(r.id)) {
        selected.add(r.id);
        changed = true;
      }
    }
  }
  return catalog.resources.filter(
    r => selected.has(r.id) && (r.kind !== 'folder' || Boolean(r.body)),
  );
}

function parentSegments(resource: Resource, catalog: Catalog): string[] {
  const segments: string[] = [];
  let current = resource.parentId;
  const seen = new Set<string>();

  while (current) {
    if (seen.has(current)) {
      throw new Error('资源目录形成循环');
    }
    seen.add(current);
    const item = catalog.resources.find(r => r.id === current);
    if (!item) {
      break;
    }
    const siblings = catalog.resources.filter(
      r =>
        r.parentId === item.parentId &&
        safeName(r.name).toLowerCase() === safeName(item.name).toLowerCase(),
    );
    const disambiguator = siblings.length > 1 ? ` [${key(item.id).slice(0, 8)}]` : '';
    segments.unshift(safeName(item.name) + disambiguator);
    current = item.parentId;
  }

  return segments;
}

const mimeExtension: Record<string, string> = {
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'text/plain': '.txt',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
};

async function openDownloadStream(
  client: Blackboard,
  url: string,
  conditional: Record<string, string>,
  signal?: AbortSignal,
): Promise<HttpStreamResponse> {
  const baseOrigin = new URL(client.baseUrl).origin;
  if (new URL(url).origin !== baseOrigin) {
    throw new Error('文件跳转到外部站点，需要单独支持该来源。');
  }

  if (client.http && typeof client.http.getStream === 'function') {
    const response = await client.http.getStream(url, {
      headers: conditional,
      maxRedirects: 8,
      timeout: 120_000,
      signal,
      requireRedirectLocation: true,
      beforeRedirect: nextUrl => {
        if (/\/webapps\/login|\/cas\/login|\/adfs\//i.test(nextUrl.href)) {
          throw new LoginRequired();
        }
        if (nextUrl.origin !== baseOrigin) {
          throw new Error('文件跳转到外部站点，需要单独支持该来源。');
        }
      },
    });

    if (response.status === 401) {
      await response.cancel();
      throw new LoginRequired();
    }
    if (response.status === 403) {
      await response.cancel();
      throw new Error('服务器拒绝访问该附件（HTTP 403），请检查该资源的权限。');
    }
    if (response.status !== 304 && !response.ok) {
      await response.cancel();
      throw new Error(`下载失败（HTTP ${response.status}）`);
    }
    return response;
  }

  // Fallback for lightweight test stubs that only provide client.cookieHeader(url).
  let current = url;
  for (let hop = 0; hop < 8; hop++) {
    if (new URL(current).origin !== baseOrigin) {
      throw new Error('文件跳转到外部站点，需要单独支持该来源。');
    }
    const cookie = await client.cookieHeader(current);
    const timeoutSignal = AbortSignal.timeout(120_000);
    const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    const raw = await fetch(current, {
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        ...(cookie ? { Cookie: cookie } : {}),
        ...conditional,
      },
      redirect: 'manual',
      signal: combinedSignal,
    });
    if ([301, 302, 303, 307, 308].includes(raw.status)) {
      const location = raw.headers.get('location');
      await raw.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error('下载重定向缺少目标');
      }
      current = new URL(location, current).href;
      if (/\/webapps\/login|\/cas\/login|\/adfs\//i.test(current)) {
        throw new LoginRequired();
      }
      continue;
    }
    if (raw.status === 401) {
      await raw.body?.cancel().catch(() => {});
      throw new LoginRequired();
    }
    if (raw.status === 403) {
      await raw.body?.cancel().catch(() => {});
      throw new Error('服务器拒绝访问该附件（HTTP 403），请检查该资源的权限。');
    }
    if (raw.status !== 304 && !raw.ok) {
      await raw.body?.cancel().catch(() => {});
      throw new Error(`下载失败（HTTP ${raw.status}）`);
    }
    return {
      status: raw.status,
      ok: raw.ok,
      url: current,
      headers: raw.headers,
      stream: raw.body,
      cancel: async () => {
        await raw.body?.cancel().catch(() => {});
      },
    };
  }
  throw new Error('下载重定向次数过多');
}

export async function downloadOne(
  client: Blackboard,
  resource: Resource,
  catalog: Catalog,
  options: { signal?: AbortSignal } = {},
): Promise<ItemResult> {
  if (typeof client.withSession === 'function') {
    return client.withSession(() => downloadAttempt(client, resource, catalog, options));
  }
  return downloadAttempt(client, resource, catalog, options);
}

async function downloadAttempt(
  client: Blackboard,
  resource: Resource,
  catalog: Catalog,
  options: { signal?: AbortSignal } = {},
): Promise<ItemResult> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error('下载任务已中止。');
  }

  const result = { id: resource.id, name: resource.name };
  const root = path.resolve(await courseDirectory(catalog.course));
  const dir = inside(root, ...parentSegments(resource, catalog));
  await ensureDirectory(root, dir);

  const receiptFile = path.join(getDataDir(), 'receipts', `${key(root + resource.id)}.json`);
  const old = await readJson<Receipt | undefined>(receiptFile, undefined);
  let oldHash: string | undefined;
  if (old) {
    inside(root, path.relative(root, old.file));
    const oldStat = await fs.lstat(old.file).catch(() => undefined);
    if (oldStat?.isSymbolicLink()) {
      throw new Error('目标文件是符号链接');
    }
    oldHash = await fileHash(old.file);
  }

  const conditional: Record<string, string> = {};
  if (old && oldHash === old.hash && path.dirname(old.file) === dir) {
    if (old.etag) {
      conditional['If-None-Match'] = old.etag;
    } else if (old.lastModified) {
      conditional['If-Modified-Since'] = old.lastModified;
    }
  }

  let filename: string;
  let etag: string | undefined;
  let lastModified: string | undefined;
  let contentHash: string;
  let bytes: number;

  const temp = inside(dir, `.bb-${crypto.randomUUID()}.part`);
  try {
    if (resource.kind === 'file') {
      const response = await openDownloadStream(
        client,
        resource.downloadUrl || resource.url,
        conditional,
        options.signal,
      );

      if (response.status === 304) {
        await response.cancel();
        if (!old || oldHash !== old.hash) {
          throw new Error('服务器返回无变化，但本地副本不可用');
        }
        client.markValid?.();
        await client.flushSession?.();
        return { ...result, status: 'unchanged', file: old.file };
      }

      const mime = (response.headers.get('content-type') || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      filename =
        dispositionName(response.headers.get('content-disposition')) ||
        safeName(resource.name);
      if (!path.extname(filename)) {
        filename += mimeExtension[mime] || '.bin';
      }
      if (!response.stream) {
        throw new Error('服务器返回空响应');
      }

      etag = response.headers.get('etag') || undefined;
      lastModified = response.headers.get('last-modified') || undefined;

      const hasher = crypto.createHash('sha256');
      bytes = 0;
      let prefix = Buffer.alloc(0);

      const meter = new Transform({
        transform(chunk: Buffer, _, callback) {
          if (options.signal?.aborted) {
            callback(
              options.signal.reason instanceof Error
                ? options.signal.reason
                : new Error('下载任务已中止。'),
            );
            return;
          }
          bytes += chunk.length;
          if (prefix.length < 65_536) {
            prefix = Buffer.concat([
              prefix,
              chunk.subarray(0, 65_536 - prefix.length),
            ]);
          }
          if (bytes > 2 * 1024 ** 3) {
            callback(new Error('文件超过当前 2 GiB 限制'));
            return;
          }
          hasher.update(chunk);
          callback(null, chunk);
        },
      });

      await pipeline(
        Readable.fromWeb(response.stream as any),
        meter,
        createWriteStream(temp, { flags: 'wx' }),
        ...(options.signal ? [{ signal: options.signal }] : []),
      );

      const start = prefix.toString('utf8');
      if (/type\s*=\s*["']password["']|<title[^>]*>\s*(?:Login|Sign in|登录)/i.test(start)) {
        throw new LoginRequired();
      }
      if (mime === 'text/html' && !/\.html?$/i.test(filename)) {
        throw new Error('下载返回了 HTML 页面，未将其冒充文件保存。');
      }
      const expected = response.headers.get('content-length');
      if (expected && !response.headers.get('content-encoding') && bytes !== Number(expected)) {
        throw new Error('文件长度不完整');
      }

      // Persist rotated cookies captured during streaming download back to storage-state.json.
      client.markValid?.();
      await client.flushSession?.();

      contentHash = hasher.digest('hex');
    } else {
      const isShortcut = resource.kind === 'link' || resource.kind === 'unsupported';
      filename = safeName(resource.name) + (isShortcut ? '.url' : '.txt');
      const text = isShortcut
        ? `[InternetShortcut]\r\nURL=${resource.url.replace(/[\r\n]/g, '')}\r\n`
        : `${resource.name}\n\nSource: ${resource.url}\n\n${resource.body || ''}\n`;
      const buffer = Buffer.from(text);
      contentHash = hash(buffer);
      bytes = buffer.length;
      await fs.writeFile(temp, buffer, { flag: 'wx' });
    }

    return await withSerial(`destination:${path.resolve(dir).toLowerCase()}`, async () => {
      let destination = inside(dir, safeName(filename));
      if (old && path.dirname(old.file) === dir) {
        destination = old.file;
      } else {
        let collision = 0;
        while (await fs.lstat(destination).catch(() => undefined)) {
          const ext = path.extname(filename);
          const base = safeName(path.basename(filename, ext));
          const suffix = `${key(resource.id).slice(0, 8)}${collision ? `-${collision}` : ''}`;
          destination = inside(dir, `${base} [${suffix}]${ext}`);
          collision++;
        }
      }

      const destStat = await fs.lstat(destination).catch(() => undefined);
      if (destStat?.isSymbolicLink()) {
        throw new Error('目标文件是符号链接');
      }

      const existingHash = await fileHash(destination);
      let status: ItemResult['status'] = existingHash ? 'updated' : 'downloaded';
      if (existingHash === contentHash) {
        status = 'unchanged';
      } else {
        if (existingHash) {
          const versions = inside(root, '.versions', key(resource.id));
          await ensureDirectory(root, versions);
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
          const archive = inside(
            versions,
            `${timestamp}-${existingHash.slice(0, 8)}-${path.basename(destination)}`,
          );
          await fs.copyFile(destination, archive, fs.constants.COPYFILE_EXCL);
        }
        await fs.rename(temp, destination);
      }

      const receipt: Receipt = {
        resourceId: resource.id,
        file: destination,
        hash: contentHash,
        etag,
        lastModified,
        bytes,
        savedAt: new Date().toISOString(),
      };
      await writeJson(receiptFile, receipt);

      return {
        ...result,
        status: resource.kind === 'unsupported' ? 'unsupported' : status,
        file: destination,
        message: resource.reason,
      };
    });
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}
