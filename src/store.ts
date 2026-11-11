import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import type { Config } from './types.js';

export const dataDir = path.resolve(process.env.BB_SYNC_HOME || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'CUHKSZBlackboardSync'));
export const hash = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');
export const key = (value: string) => hash(value).slice(0, 16);
export function safeName(value: string): string {
  let result = value.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim();
  if (!result || /^\.+$/.test(result)) result = '_';
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(result)) result = '_' + result;
  return result.slice(0, 100).replace(/[. ]+$/g, '') || '_';
}
export function inside(root: string, ...parts: string[]): string {
  const target = path.resolve(root, ...parts);
  const relative = path.relative(path.resolve(root), target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('目标路径超出下载目录');
  return target;
}
export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) as T; }
  catch (e: any) { if (e.code === 'ENOENT') return fallback; throw e; }
}
export async function writeJson(file: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    await fs.rename(temp, file);
  } finally { await fs.unlink(temp).catch(() => {}); }
}
export async function config(): Promise<Config> {
  return readJson(path.join(dataDir, 'config.json'), {
    baseUrl: 'https://bb.cuhk.edu.cn',
    downloadRoot: path.join(os.homedir(), 'Downloads', 'CUHKSZ-Courses'),
    courseDirectories: {}, browserChannel: 'msedge'
  });
}
export async function lock(name: string): Promise<() => Promise<void>> {
  await fs.mkdir(dataDir, { recursive: true });
  const file = path.join(dataDir, name + '.lock');
  for (let i = 0; i < 2; i++) {
    try {
      const handle = await fs.open(file, 'wx', 0o600);
      await handle.writeFile(String(process.pid)); await handle.close();
      return async () => { await fs.unlink(file).catch(() => {}); };
    } catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(await fs.readFile(file, 'utf8').catch(() => '0'));
      if (pid > 0) { try { process.kill(pid, 0); throw new Error(`另一个操作正在进行（${name}）；请稍后重试。`); } catch (err: any) { if (err.code !== 'ESRCH') throw err; } }
      else throw new Error(`锁文件尚未就绪（${name}）；请稍后重试。`);
      await fs.unlink(file).catch(() => {});
    }
  }
  throw new Error('无法取得操作锁');
}
