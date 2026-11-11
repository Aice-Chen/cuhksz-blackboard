import { build } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const plugin = path.join(root, 'plugins', 'cuhksz-blackboard');
await fs.mkdir(path.join(plugin, 'dist'), { recursive: true });
const ui = await build({ entryPoints: [path.join(root, 'src/ui/connection.ts')], bundle: true, platform: 'browser', format: 'esm', target: 'es2022', minify: true, write: false });
const html = await fs.readFile(path.join(root, 'src/ui/connection.html'), 'utf8');
await fs.writeFile(path.join(plugin, 'dist/connection.html'), html.replace('/* APP_SCRIPT */', () => ui.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')));
await build({ entryPoints: [path.join(root, 'src/cli.ts')], outfile: path.join(plugin,'dist/main.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22', external: ['playwright'],
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' } });
for (const pkg of ['playwright','playwright-core']) await fs.cp(path.join(root,'node_modules',pkg),path.join(plugin,'node_modules',pkg),{recursive:true});
console.log('Built self-contained plugin: ' + plugin);
