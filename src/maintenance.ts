import fs from 'node:fs/promises';
import path from 'node:path';
import { dataDir, inside } from './store.js';

// Only disposable browser caches; cookies, local storage and browser settings stay intact.
const browserCaches = [
  'BrowserMetrics', 'GrShaderCache', 'ShaderCache', 'GraphiteDawnCache',
  'Default/Cache', 'Default/Code Cache', 'Default/GPUCache',
  'Default/DawnGraphiteCache', 'Default/DawnWebGPUCache'
];

// Call only after the dedicated login browser has closed.
export async function clearBrowserCaches() {
  const removed: string[] = [];
  const profile = inside(dataDir, 'browser-profile');
  for (const relative of browserCaches) {
    const target = inside(profile, ...relative.split('/'));
    let cursor = path.parse(target).root; let safe = true;
    // Check every ancestor; never follow junctions or symlinks.
    for (const part of target.slice(cursor.length).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part);
      const stat = await fs.lstat(cursor).catch((error: any) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) { safe = false; break; }
    }
    if (!safe) continue;
    const directories = [target]; const files: string[] = [];
    for (let i = 0; i < directories.length && safe; i++) {
      for (const entry of await fs.readdir(directories[i], { withFileTypes: true })) {
        const file = inside(target, path.relative(target, directories[i]), entry.name);
        if (entry.isSymbolicLink()) { safe = false; break; }
        if (entry.isDirectory()) directories.push(file);
        else if (entry.isFile()) files.push(file);
        else { safe = false; break; }
      }
    }
    if (!safe) continue;
    // Delete the validated files individually; rmdir can only remove empty directories.
    for (const file of files) await fs.unlink(file);
    for (const directory of directories.reverse()) await fs.rmdir(directory);
    removed.push(relative);
  }
  return { removed };
}
