/** Bundle the in-page engine into one classic script that the extension injects into frames. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { devtoolsPlugin, inlineCssPlugin, playwrightAliases, snapshotPlugin } from './plugin.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const result = await esbuild.build({
  entryPoints: [path.join(root, 'src/engine.ts')],
  outfile: path.join(root, 'dist/engine.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  minify: true,
  // Accessible-name errors print class names, so keep them readable.
  keepNames: true,
  charset: 'utf8',
  legalComments: 'none',
  banner: {
    js: '/*! Includes Playwright (c) Microsoft Corporation, Apache-2.0, and parts of Chrome DevTools (c) The Chromium Authors, BSD-3-Clause */',
  },
  alias: playwrightAliases,
  plugins: [inlineCssPlugin, snapshotPlugin, devtoolsPlugin],
  metafile: true,
  logLevel: 'warning',
});
const [size] = Object.values(result.metafile.outputs).map((output) => output.bytes);
console.log(`engine.js ${(size / 1024).toFixed(0)} KB`);
