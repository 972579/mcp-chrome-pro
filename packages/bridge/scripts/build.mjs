/**
 * Bundle the command line tool and its dependencies, so the npm package installs nothing else, and
 * add the built extension, so both always have the same version.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { writeNotices } from '../../../scripts/notices.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
fs.rmSync(path.join(root, 'dist'), { recursive: true, force: true });
const { metafile } = await esbuild.build({
  absWorkingDir: root,
  metafile: true,
  entryPoints: { cli: 'src/cli.ts' },
  outdir: 'dist',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  chunkNames: 'chunks/[name]-[hash]',
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: 'warning',
});
fs.chmodSync(path.join(root, 'dist/cli.js'), 0o755);
const extension = path.join(root, '../extension/.output/chrome-mv3');
if (!fs.existsSync(path.join(extension, 'manifest.json')))
  throw new Error('The extension is not built yet. Run "pnpm build" in the main folder.');
fs.cpSync(extension, path.join(root, 'dist/extension'), { recursive: true });
writeNotices({
  files: Object.keys(metafile.inputs).map((file) => path.resolve(root, file)),
  output: path.join(root, 'THIRD_PARTY_NOTICES.md'),
});
for (const file of ['LICENSE', 'README.md'])
  fs.copyFileSync(path.join(root, '../..', file), path.join(root, file));
console.log('bridge built');
