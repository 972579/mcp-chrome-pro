/** Generate the public files WXT copies: the page engine and the sandbox page with its script. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { writeNotices } from '../../../scripts/notices.mjs';
import { inlineCssPlugin, playwrightAliases } from '../../engine/scripts/plugin.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
fs.mkdirSync(publicDir, { recursive: true });
fs.copyFileSync(path.join(root, '../engine/dist/engine.js'), path.join(publicDir, 'engine.js'));

/**
 * Bundle one script for embedding into sandbox.html.
 * @param {string} entry Source file below src/sandbox.
 * @returns {Promise<string>} Script text that is safe inside a script element.
 */
async function bundle(entry) {
  const { outputFiles } = await esbuild.build({
    entryPoints: [path.join(root, 'src/sandbox', entry)],
    bundle: true,
    write: false,
    format: 'iife',
    target: 'chrome120',
    minify: true,
    keepNames: true,
    charset: 'ascii',
    alias: playwrightAliases,
    plugins: [inlineCssPlugin],
    logLevel: 'warning',
  });
  return outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
}

// Inline, because a sandboxed page has an opaque origin and cannot load the extension's files.
const [runtime, host] = await Promise.all([bundle('runtime.ts'), bundle('host.ts')]);
fs.writeFileSync(
  path.join(publicDir, 'sandbox.html'),
  `<!doctype html><meta charset="utf-8"><title>sandbox</title><script type="text/plain" id="runtime">${runtime}</script><script>${host}</script>\n`,
);
console.log(`sandbox.html ${((runtime.length + host.length) / 1024).toFixed(0)} KB`);

writeNotices({
  files: [],
  packages: [
    path.join(root, 'node_modules/gifenc'),
    // With its two dependencies, which pnpm keeps next to it.
    ...['trace-mapping', 'resolve-uri', 'sourcemap-codec'].map((name) =>
      path.join(
        fs.realpathSync(path.join(root, 'node_modules/@jridgewell/trace-mapping')),
        '..',
        name,
      ),
    ),
  ],
  vendored: [
    { name: 'Playwright (Apache-2.0)', folder: path.join(root, '../engine/vendor/playwright') },
    {
      name: 'Chrome DevTools (BSD-3-Clause)',
      folder: path.join(root, '../engine/vendor/devtools'),
    },
  ],
  output: path.join(publicDir, 'THIRD_PARTY_NOTICES.md'),
});
fs.copyFileSync(path.join(root, '../../LICENSE'), path.join(publicDir, 'LICENSE'));
