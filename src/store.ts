import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { withSerial } from './concurrency.js';
import type { Config, Job } from './types.js';

export const bootId = crypto.randomUUID();

function resolveCurrentDataDir(): string {
  return path.resolve(
    process.env.BB_SYNC_HOME ||
      path.join(
        process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'),
        'CUHKSZBlackboardSync',
      ),
  );
}

// Retained as a live-updated export for backward compatibility with existing callers;
// all internal operations resolve dynamically through getDataDir().
export let dataDir: string = resolveCurrentDataDir();

export function getDataDir(): string {
  const current = resolveCurrentDataDir();
  if (dataDir !== current) {
    dataDir = current;
  }
  return current;
}

export function setDataDir(dir?: string): string {
  if (dir === undefined) {
    delete process.env.BB_SYNC_HOME;
  } else {
    process.env.BB_SYNC_HOME = dir;
  }
  return getDataDir();
}

export const hash = (data: string | Buffer): string =>
  crypto.createHash('sha256').update(data).digest('hex');

export const key = (value: string): string => hash(value).slice(0, 16);

export function safeName(value: string): string {
  let result = value
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!result || /^\.+$/.test(result)) {
    result = '_';
  }
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(result)) {
    result = '_' + result;
  }
  return result.slice(0, 100).replace(/[. ]+$/g, '') || '_';
}

export function isPathWithin(root: string, target: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const normRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const normTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const relative = path.relative(normRoot, normTarget);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function inside(root: string, ...parts: string[]): string {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, ...parts);
  const relative = path.relative(resolvedRoot, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('目标路径超出下载目录');
  }
  return target;
}

export function parseAllowedDownloadRoots(
  raw = process.env.BB_ALLOWED_DOWNLOAD_ROOTS,
): string[] | null {
  if (!raw || !raw.trim()) {
    return null;
  }
  const trimmed = raw.trim();
  let entries: string[];
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string')) {
      throw new Error('BB_ALLOWED_DOWNLOAD_ROOTS JSON 格式无效，应为字符串数组。');
    }
    entries = parsed;
  } else if (process.platform === 'win32') {
    entries = trimmed.split(';');
  } else {
    entries = trimmed.split(/[:;]/);
  }
  const roots = entries.map(entry => entry.trim()).filter(Boolean);
  if (roots.length === 0) {
    return null;
  }
  for (const root of roots) {
    if (!path.isAbsolute(root)) {
      throw new Error(`BB_ALLOWED_DOWNLOAD_ROOTS 包含非绝对路径：${root}`);
    }
  }
  return roots.map(root => path.resolve(root));
}

export function getAllowedDownloadRoots(): string[] | null {
  return parseAllowedDownloadRoots(process.env.BB_ALLOWED_DOWNLOAD_ROOTS);
}

async function resolveRealTargetPath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  let cursor = resolved;
  const suffixParts: string[] = [];

  for (;;) {
    try {
      const realExisting = await fs.realpath(cursor);
      return suffixParts.length > 0
        ? path.join(realExisting, ...suffixParts.reverse())
        : realExisting;
    } catch (error: any) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      suffixParts.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export async function assertAllowedDownloadPath(targetPath: string): Promise<string> {
  const resolvedTarget = path.resolve(targetPath);
  const allowedRoots = getAllowedDownloadRoots();
  if (!allowedRoots) {
    return resolvedTarget;
  }

  const realTarget = await resolveRealTargetPath(resolvedTarget);
  for (const root of allowedRoots) {
    const realRoot = await fs.realpath(root).catch(() => root);
    if (isPathWithin(root, resolvedTarget) && isPathWithin(realRoot, realTarget)) {
      return resolvedTarget;
    }
  }

  throw new Error('目标下载目录不在允许的挂载根目录白名单内（BB_ALLOWED_DOWNLOAD_ROOTS）。');
}

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      return fallback;
    }
    throw error;
  }
}

export async function writeJson(file: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${bootId}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}

export interface EncryptedEnvelopeV1 {
  encrypted: true;
  v: 1;
  iv: string;
  tag: string;
  data: string;
}

export interface SessionFileReadResult<T> {
  state: T;
  encrypted: boolean;
  exists: boolean;
}

function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelopeV1 {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).encrypted === true
  );
}

function deriveEncryptionKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret, 'utf8').digest();
}

export function encryptSessionPayload(data: unknown, secret: string): EncryptedEnvelopeV1 {
  if (!secret) {
    throw new Error('加密密钥不能为空。');
  }
  const keyBytes = deriveEncryptionKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBytes, iv);
  const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    encrypted: true,
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  };
}

export function decryptSessionPayload<T>(envelope: EncryptedEnvelopeV1, secret: string): T {
  if (!secret) {
    throw new Error('会话文件已加密，但未配置 STORAGE_ENCRYPTION_SECRET。');
  }
  if (
    envelope.v !== 1 ||
    typeof envelope.iv !== 'string' ||
    typeof envelope.tag !== 'string' ||
    typeof envelope.data !== 'string'
  ) {
    throw new Error('加密会话文件格式不受支持。');
  }
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.data, 'base64');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('加密会话文件认证参数长度无效。');
  }

  try {
    const keyBytes = deriveEncryptionKey(secret);
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBytes, iv, {
      authTagLength: 16,
    });
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8')) as T;
  } catch {
    throw new Error('无法解密已保存的会话文件，请确认 STORAGE_ENCRYPTION_SECRET 是否正确。');
  }
}

export async function readSessionStateWithMeta<T>(
  fallback: T,
  file = path.join(getDataDir(), 'storage-state.json'),
): Promise<SessionFileReadResult<T>> {
  const raw = await readJson<unknown>(file, undefined);
  if (raw === undefined) {
    return { state: fallback, encrypted: false, exists: false };
  }
  if (isEncryptedEnvelope(raw)) {
    const secret = process.env.STORAGE_ENCRYPTION_SECRET || '';
    const decrypted = decryptSessionPayload<T>(raw, secret);
    return { state: decrypted, encrypted: true, exists: true };
  }
  return { state: raw as T, encrypted: false, exists: true };
}

export async function readSessionState<T>(
  fallback: T,
  file = path.join(getDataDir(), 'storage-state.json'),
): Promise<T> {
  const result = await readSessionStateWithMeta(fallback, file);
  return result.state;
}

export async function writeSessionState(
  state: unknown,
  file = path.join(getDataDir(), 'storage-state.json'),
): Promise<void> {
  const secret = process.env.STORAGE_ENCRYPTION_SECRET;
  if (secret && secret.length > 0) {
    const envelope = encryptSessionPayload(state, secret);
    await writeJson(file, envelope);
    return;
  }
  await writeJson(file, state);
}

export async function config(): Promise<Config> {
  const dir = getDataDir();
  const allowedRoots = getAllowedDownloadRoots();
  const defaultDownloadRoot =
    allowedRoots?.[0] ??
    (process.env.BB_RUNTIME_MODE === 'server'
      ? path.join(dir, 'downloads')
      : path.join(os.homedir(), 'Downloads', 'CUHKSZ-Courses'));

  return readJson<Config>(path.join(dir, 'config.json'), {
    baseUrl: process.env.BB_BASE_URL?.trim() || 'https://bb.cuhk.edu.cn',
    downloadRoot: defaultDownloadRoot,
    courseDirectories: {},
    browserChannel: 'msedge',
  });
}

export interface LockRecord {
  pid: number;
  bootId?: string;
  acquiredAt?: string;
  token?: string;
}

export function isPidAlive(pid?: number): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error.code !== 'ESRCH';
  }
}

export function isOwnerAlive(
  pid?: number,
  ownerBootId?: string,
  options: { currentBootId?: string; runtimeMode?: string } = {},
): boolean {
  const activeBootId = options.currentBootId ?? bootId;
  const runtimeMode = options.runtimeMode ?? process.env.BB_RUNTIME_MODE;

  if (ownerBootId && ownerBootId === activeBootId) {
    return true;
  }
  // In single-instance server mode, any lock or running job from a previous bootId is stale,
  // even when container PID 1 is reused across container restarts.
  if (runtimeMode === 'server') {
    return false;
  }
  // On any OS, if a record claims our own PID with a different bootId (or missing bootId from
  // a crashed process whose PID was recycled to us), the previous owner is dead.
  if (pid === process.pid && ownerBootId !== activeBootId) {
    return false;
  }
  return isPidAlive(pid);
}

function parseLockContent(raw: string): LockRecord | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && typeof parsed.pid === 'number') {
        return {
          pid: parsed.pid,
          bootId: typeof parsed.bootId === 'string' ? parsed.bootId : undefined,
          acquiredAt: typeof parsed.acquiredAt === 'string' ? parsed.acquiredAt : undefined,
          token: typeof parsed.token === 'string' ? parsed.token : undefined,
        };
      }
    } catch {
      return null;
    }
  }
  const numericPid = Number(trimmed);
  if (Number.isInteger(numericPid) && numericPid > 0) {
    return { pid: numericPid };
  }
  return null;
}

async function createExclusiveLockFile(file: string, payload: string): Promise<void> {
  const staging = `${file}.${bootId}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(staging, payload, { mode: 0o600 });
  try {
    await fs.link(staging, file);
  } catch (error: any) {
    if (error.code === 'EEXIST') {
      throw error;
    }
    // Fallback for filesystems that disallow hard links.
    if (['EXDEV', 'ENOSYS', 'EPERM', 'ENOTSUP', 'EACCES'].includes(error.code)) {
      const handle = await fs.open(file, 'wx', 0o600);
      try {
        await handle.writeFile(payload);
      } finally {
        await handle.close();
      }
      return;
    }
    throw error;
  } finally {
    await fs.unlink(staging).catch(() => {});
  }
}

async function evictStaleLockSafely(file: string): Promise<boolean> {
  const trash = `${file}.${bootId}.${crypto.randomUUID()}.stale`;
  try {
    await fs.rename(file, trash);
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      return true;
    }
    throw error;
  }

  try {
    const movedRaw = await fs.readFile(trash, 'utf8').catch(() => '');
    const movedRecord = parseLockContent(movedRaw);
    if (movedRecord && isOwnerAlive(movedRecord.pid, movedRecord.bootId)) {
      // Another contender replaced the stale lock right before rename; restore it immediately.
      await fs.link(trash, file).catch(async () => {
        await fs.rename(trash, file).catch(() => {});
      });
      return false;
    }
    return true;
  } finally {
    await fs.unlink(trash).catch(() => {});
  }
}

async function releaseOwnedLockSafely(file: string, token: string): Promise<void> {
  const raw = await fs.readFile(file, 'utf8').catch(() => '');
  const current = parseLockContent(raw);
  if (!current || current.token !== token) {
    return;
  }
  const trash = `${file}.${token}.releasing`;
  try {
    await fs.rename(file, trash);
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      return;
    }
    throw error;
  }
  try {
    const movedRaw = await fs.readFile(trash, 'utf8').catch(() => '');
    const moved = parseLockContent(movedRaw);
    if (moved && moved.token && moved.token !== token) {
      await fs.link(trash, file).catch(async () => {
        await fs.rename(trash, file).catch(() => {});
      });
    }
  } finally {
    await fs.unlink(trash).catch(() => {});
  }
}

export async function lock(name: string): Promise<() => Promise<void>> {
  const dir = getDataDir();
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${name}.lock`);

  return withSerial(`lock-acquire:${file}`, async () => {
    const token = crypto.randomUUID();
    const record: LockRecord = {
      pid: process.pid,
      bootId,
      acquiredAt: new Date().toISOString(),
      token,
    };
    const payload = JSON.stringify(record) + '\n';

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await createExclusiveLockFile(file, payload);
        let released = false;
        return async () => {
          if (released) {
            return;
          }
          released = true;
          await releaseOwnedLockSafely(file, token).catch(() => {});
        };
      } catch (error: any) {
        if (error.code !== 'EEXIST') {
          throw error;
        }
        let raw = await fs.readFile(file, 'utf8').catch(() => '');
        if (!raw.trim()) {
          await new Promise(resolve => setTimeout(resolve, 15));
          raw = await fs.readFile(file, 'utf8').catch(() => '');
        }
        const existing = parseLockContent(raw);
        if (!existing) {
          // Empty or corrupted lock file: check age before evicting in case wx fallback is mid-write.
          const stat = await fs.stat(file).catch(() => undefined);
          if (!stat) {
            continue;
          }
          if (Date.now() - stat.mtimeMs < 200) {
            throw new Error(`锁文件尚未就绪（${name}）；请稍后重试。`);
          }
          await evictStaleLockSafely(file);
          continue;
        }

        if (isOwnerAlive(existing.pid, existing.bootId)) {
          throw new Error(`另一个操作正在进行（${name}）；请稍后重试。`);
        }

        const evicted = await evictStaleLockSafely(file);
        if (!evicted) {
          throw new Error(`另一个操作正在进行（${name}）；请稍后重试。`);
        }
      }
    }

    throw new Error(`无法取得操作锁（${name}）`);
  });
}

export async function withLock<T>(
  name: string,
  action: () => Promise<T>,
  options: { timeoutMs?: number; retryIntervalMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 0;
  const retryIntervalMs = options.retryIntervalMs ?? 100;
  const deadline = Date.now() + timeoutMs;

  let release: (() => Promise<void>) | undefined;
  for (;;) {
    try {
      release = await lock(name);
      break;
    } catch (error) {
      const lockPath = path.join(getDataDir(), `${name}.lock`);
      const lockExists = Boolean(await fs.stat(lockPath).catch(() => undefined));
      if (timeoutMs <= 0 || Date.now() >= deadline || !lockExists) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, retryIntervalMs));
    }
  }

  try {
    return await action();
  } finally {
    await release();
  }
}

export interface RuntimeCleanupSummary {
  removedLocks: number;
  removedTempFiles: number;
  recoveredJobs: number;
}

export async function cleanupStaleRuntime(
  options: { currentBootId?: string; runtimeMode?: string } = {},
): Promise<RuntimeCleanupSummary> {
  const dir = getDataDir();
  const activeBootId = options.currentBootId ?? bootId;
  const runtimeMode = options.runtimeMode ?? process.env.BB_RUNTIME_MODE;

  const summary: RuntimeCleanupSummary = {
    removedLocks: 0,
    removedTempFiles: 0,
    recoveredJobs: 0,
  };

  const rootEntries = await fs.readdir(dir, { withFileTypes: true }).catch((error: any) => {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  });
  if (!rootEntries) {
    return summary;
  }

  const isTempArtifact = (fileName: string): boolean => {
    if (fileName.includes(`.${activeBootId}.`)) {
      return false;
    }
    return (
      fileName.endsWith('.tmp') ||
      fileName.endsWith('.stale') ||
      fileName.endsWith('.releasing') ||
      (fileName.startsWith('.bb-') && fileName.endsWith('.part'))
    );
  };

  for (const entry of rootEntries) {
    if (!entry.isFile()) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.name.endsWith('.lock')) {
      const raw = await fs.readFile(fullPath, 'utf8').catch(() => '');
      const parsed = parseLockContent(raw);
      if (
        !parsed ||
        !isOwnerAlive(parsed.pid, parsed.bootId, {
          currentBootId: activeBootId,
          runtimeMode,
        })
      ) {
        await fs.unlink(fullPath).catch(() => {});
        summary.removedLocks++;
      }
      continue;
    }
    if (isTempArtifact(entry.name)) {
      await fs.unlink(fullPath).catch(() => {});
      summary.removedTempFiles++;
    }
  }

  for (const sub of ['jobs', 'catalogs', 'receipts']) {
    const subDir = path.join(dir, sub);
    const subEntries = await fs.readdir(subDir, { withFileTypes: true }).catch(() => []);
    for (const entry of subEntries) {
      if (!entry.isFile()) {
        continue;
      }
      const fullPath = path.join(subDir, entry.name);
      if (isTempArtifact(entry.name)) {
        await fs.unlink(fullPath).catch(() => {});
        summary.removedTempFiles++;
        continue;
      }
      if (sub === 'jobs' && /^[0-9a-f-]{36}\.json$/.test(entry.name)) {
        const job = await readJson<Job | undefined>(fullPath, undefined);
        if (!job) {
          continue;
        }
        const staleRunning =
          job.status === 'running' &&
          !isOwnerAlive(job.pid, job.bootId, {
            currentBootId: activeBootId,
            runtimeMode,
          });
        const staleQueued =
          job.status === 'queued' &&
          ((runtimeMode === 'server' && job.bootId !== activeBootId) ||
            Date.now() - Date.parse(job.startedAt) > 120_000);
        if (staleRunning || staleQueued) {
          job.status = 'failed';
          job.finishedAt = new Date().toISOString();
          job.error =
            job.error ||
            '执行进程已退出或实例已重启；重新发起增量同步可继续未完成项目。';
          await writeJson(fullPath, job);
          summary.recoveredJobs++;
        }
      }
    }
  }

  return summary;
}
