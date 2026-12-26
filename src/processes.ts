import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getDataDir } from './store.js';

export async function launchWorker(command: string, args: string[] = []): Promise<number> {
  // An old MCP process can outlive its installed plugin directory after an upgrade.
  await fsp.access(process.argv[1]);
  const logsDir = path.join(getDataDir(), 'logs');
  await fsp.mkdir(logsDir, { recursive: true });

  const logFile = path.join(logsDir, `${command.replace(/^_/, '')}.log`);
  const fd = fs.openSync(logFile, 'w', 0o600);
  try {
    const child = spawn(
      process.execPath,
      [...process.execArgv, process.argv[1], command, ...args],
      {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', fd, fd],
        env: process.env,
      },
    );
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    return child.pid!;
  } finally {
    fs.closeSync(fd);
  }
}
