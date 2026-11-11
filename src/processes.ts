import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { dataDir } from './store.js';
export async function launchWorker(command: string, args: string[] = []): Promise<number> {
  // An old MCP process can outlive its installed plugin directory after an upgrade.
  await fsp.access(process.argv[1]);
  await fsp.mkdir(path.join(dataDir, 'logs'), { recursive: true });
  const fd = fs.openSync(path.join(dataDir, 'logs', command.replace(/^_/, '') + '.log'), 'w', 0o600);
  try {
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1], command, ...args], {
      detached: true, windowsHide: true, stdio: ['ignore', fd, fd], env: process.env
    });
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref(); return child.pid!;
  } finally { fs.closeSync(fd); }
}
