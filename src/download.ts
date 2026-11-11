import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Blackboard } from './blackboard.js';
import { config, dataDir, hash, inside, key, readJson, safeName, writeJson } from './store.js';
import { LoginRequired, type Catalog, type Course, type ItemResult, type Receipt, type Resource } from './types.js';
import { withSerial } from './concurrency.js';

export async function fileHash(file: string): Promise<string | undefined> {
  try { const h = crypto.createHash('sha256'); for await (const chunk of createReadStream(file)) h.update(chunk); return h.digest('hex'); }
  catch (e: any) { if (e.code === 'ENOENT') return; throw e; }
}
export function dispositionName(value: string | null): string | undefined {
  if (!value) return;
  const encoded = value.match(/filename\*\s*=\s*(?:UTF-8'[^']*')?([^;]+)/i)?.[1];
  if (encoded) { try { return safeName(decodeURIComponent(encoded.trim().replace(/^"|"$/g, ''))); } catch {} }
  const plain = value.match(/filename\s*=\s*(?:"((?:\\.|[^"])*)"|([^;]+))/i);
  return plain ? safeName((plain[1] || plain[2]).trim()) : undefined;
}
export async function courseDirectory(course: Course): Promise<string> {
  const cfg = await config();
  return cfg.courseDirectories[course.id] || cfg.courseDirectories[course.code] ||
    path.join(cfg.downloadRoot, safeName(course.term || 'Unspecified-Term'), `${safeName(course.code)}${course.id}`);
}
// Reject symlinks/junctions within a destination tree, including dangling links.
export async function ensureDirectory(root: string, dir: string): Promise<void> {
  await withSerial('directories', async () => {
    inside(root, path.relative(root, dir));
    let cursor = path.parse(path.resolve(dir)).root;
    for (const part of path.resolve(dir).slice(cursor.length).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part);
      const stat = await fs.lstat(cursor).catch((e: any) => { if (e.code !== 'ENOENT') throw e; return undefined; });
      if (stat?.isSymbolicLink()) throw new Error('目标目录包含符号链接或 junction，请选择普通文件夹。');
      if (!stat) await fs.mkdir(cursor);
      else if (!stat.isDirectory()) throw new Error('目标路径不是文件夹');
    }
  });
}
export function selectedResources(catalog: Catalog, ids?: string[]): Resource[] {
  if (!ids?.length) return catalog.resources.filter(r => r.kind !== 'folder' || !!r.body);
  for (const id of ids) if (!catalog.resources.some(r => r.id === id)) throw new Error(`找不到资源 ${id}，请刷新资源列表。`);
  const selected = new Set(ids); let changed = true;
  while (changed) { changed = false; for (const r of catalog.resources) if (r.parentId && selected.has(r.parentId) && !selected.has(r.id)) { selected.add(r.id); changed = true; } }
  return catalog.resources.filter(r => selected.has(r.id) && (r.kind !== 'folder' || !!r.body));
}
function parentSegments(resource: Resource, catalog: Catalog): string[] {
  const segments: string[] = []; let current = resource.parentId; const seen = new Set<string>();
  while (current) {
    if (seen.has(current)) throw new Error('资源目录形成循环'); seen.add(current);
    const item = catalog.resources.find(r => r.id === current); if (!item) break;
    const siblings = catalog.resources.filter(r => r.parentId === item.parentId && safeName(r.name).toLowerCase() === safeName(item.name).toLowerCase());
    segments.unshift(safeName(item.name) + (siblings.length > 1 ? ` [${key(item.id).slice(0,8)}]` : ''));
    current = item.parentId;
  }
  return segments;
}
const mimeExtension: Record<string,string> = { 'application/pdf': '.pdf', 'application/zip': '.zip', 'text/plain': '.txt', 'image/png': '.png', 'image/jpeg': '.jpg',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx', 'application/vnd.ms-powerpoint': '.ppt' };

async function downloadResponse(client: Blackboard, url: string, conditional: Record<string,string>): Promise<Response> {
  let current = url;
  for (let i = 0; i < 8; i++) {
    if (new URL(current).origin !== new URL(client.baseUrl).origin) throw new Error('文件跳转到外部站点，需要单独支持该来源。');
    const response = await fetch(current, { headers: { Cookie: await client.cookieHeader(current), ...conditional }, redirect: 'manual', signal: AbortSignal.timeout(120000) });
    if ([301,302,303,307,308].includes(response.status)) {
      const location = response.headers.get('location'); await response.body?.cancel();
      if (!location) throw new Error('下载重定向缺少目标');
      current = new URL(location, current).href;
      if (/\/webapps\/login|\/cas\/login|\/adfs\//i.test(current)) throw new LoginRequired();
      continue;
    }
    if (response.status === 401) { await response.body?.cancel(); throw new LoginRequired(); }
    if (response.status === 403) { await response.body?.cancel(); throw new Error('服务器拒绝访问该附件（HTTP 403），请检查该资源的权限。'); }
    if (response.status !== 304 && !response.ok) { await response.body?.cancel(); throw new Error(`下载失败（HTTP ${response.status}）`); }
    return response;
  }
  throw new Error('下载重定向次数过多');
}

export async function downloadOne(client: Blackboard, resource: Resource, catalog: Catalog): Promise<ItemResult> {
  return client.withSession ? client.withSession(() => downloadAttempt(client, resource, catalog)) : downloadAttempt(client, resource, catalog);
}
async function downloadAttempt(client: Blackboard, resource: Resource, catalog: Catalog): Promise<ItemResult> {
  const result = { id: resource.id, name: resource.name };
  const root = path.resolve(await courseDirectory(catalog.course));
  const dir = inside(root, ...parentSegments(resource, catalog)); await ensureDirectory(root, dir);
  const receiptFile = path.join(dataDir, 'receipts', key(root + resource.id) + '.json');
  const old = await readJson<Receipt | undefined>(receiptFile, undefined);
  let oldHash: string | undefined;
  if (old) {
    inside(root, path.relative(root, old.file));
    if ((await fs.lstat(old.file).catch(() => undefined))?.isSymbolicLink()) throw new Error('目标文件是符号链接');
    oldHash = await fileHash(old.file);
  }
  const conditional: Record<string,string> = {};
  if (old && oldHash === old.hash && path.dirname(old.file) === dir) {
    if (old.etag) conditional['If-None-Match'] = old.etag;
    else if (old.lastModified) conditional['If-Modified-Since'] = old.lastModified;
  }
  let filename: string; let etag: string | undefined; let lastModified: string | undefined;
  let contentHash: string; let bytes: number;
  const temp = inside(dir, `.bb-${crypto.randomUUID()}.part`);
  try {
    if (resource.kind === 'file') {
      const response = await downloadResponse(client, resource.downloadUrl || resource.url, conditional);
      if (response.status === 304) { await response.body?.cancel(); if (!old || oldHash !== old.hash) throw new Error('服务器返回无变化，但本地副本不可用'); return { ...result, status: 'unchanged', file: old.file }; }
      const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      filename = dispositionName(response.headers.get('content-disposition')) || safeName(resource.name);
      if (!path.extname(filename)) filename += mimeExtension[mime] || '.bin';
      if (!response.body) throw new Error('服务器返回空响应');
      etag = response.headers.get('etag') || undefined; lastModified = response.headers.get('last-modified') || undefined;
      const h = crypto.createHash('sha256'); bytes = 0; let prefix = Buffer.alloc(0);
      const meter = new Transform({ transform(chunk: Buffer, _, callback) {
        bytes += chunk.length; if (prefix.length < 65536) prefix = Buffer.concat([prefix, chunk.subarray(0, 65536-prefix.length)]);
        if (bytes > 2 * 1024**3) return callback(new Error('文件超过当前 2 GiB 限制'));
        h.update(chunk); callback(null, chunk);
      } });
      await pipeline(Readable.fromWeb(response.body as any), meter, createWriteStream(temp, { flags: 'wx' }));
      const start = prefix.toString('utf8');
      if (/type\s*=\s*["']password["']|<title[^>]*>\s*(?:Login|Sign in|登录)/i.test(start)) throw new LoginRequired();
      if (mime === 'text/html' && !/\.html?$/i.test(filename)) throw new Error('下载返回了 HTML 页面，未将其冒充文件保存。');
      const expected = response.headers.get('content-length');
      if (expected && !response.headers.get('content-encoding') && bytes !== Number(expected)) throw new Error('文件长度不完整');
      contentHash = h.digest('hex');
    } else {
      filename = safeName(resource.name) + (resource.kind === 'link' || resource.kind === 'unsupported' ? '.url' : '.txt');
      const text = resource.kind === 'link' || resource.kind === 'unsupported'
        ? `[InternetShortcut]\r\nURL=${resource.url.replace(/[\r\n]/g, '')}\r\n`
        : `${resource.name}\n\nSource: ${resource.url}\n\n${resource.body || ''}\n`;
      const buffer = Buffer.from(text); contentHash = hash(buffer); bytes = buffer.length;
      await fs.writeFile(temp, buffer, { flag: 'wx' });
    }
    return await withSerial(`destination:${path.resolve(dir).toLowerCase()}`, async () => {
      let destination = inside(dir, safeName(filename));
      if (old && path.dirname(old.file) === dir) destination = old.file;
      else {
        let collision = 0;
        while (await fs.lstat(destination).catch(() => undefined)) {
          const ext = path.extname(filename);
          destination = inside(dir, `${safeName(path.basename(filename, ext))} [${key(resource.id).slice(0,8)}${collision ? `-${collision}` : ''}]${ext}`);
          collision++;
        }
      }
      if ((await fs.lstat(destination).catch(() => undefined))?.isSymbolicLink()) throw new Error('目标文件是符号链接');
      const existingHash = await fileHash(destination);
      let status: ItemResult['status'] = existingHash ? 'updated' : 'downloaded';
      if (existingHash === contentHash) status = 'unchanged';
      else {
        if (existingHash) {
          const versions = inside(root, '.versions', key(resource.id)); await ensureDirectory(root, versions);
          const archive = inside(versions, `${new Date().toISOString().replace(/[:.]/g,'-')}-${existingHash.slice(0,8)}-${path.basename(destination)}`);
          await fs.copyFile(destination, archive, 1);
        }
        await fs.rename(temp, destination);
      }
      const receipt: Receipt = { resourceId: resource.id, file: destination, hash: contentHash, etag, lastModified, bytes, savedAt: new Date().toISOString() };
      await writeJson(receiptFile, receipt);
      return { ...result, status: resource.kind === 'unsupported' ? 'unsupported' : status, file: destination, message: resource.reason };
    });
  } finally { await fs.unlink(temp).catch(() => {}); }
}
