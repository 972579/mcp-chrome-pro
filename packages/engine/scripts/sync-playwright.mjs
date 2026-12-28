/**
 * Vendor the parts of Playwright's in-page engine that this project bundles.
 *
 * Fetches one pinned tag with a sparse, shallow clone, asks esbuild which source files the entry
 * points really need, and copies only those (plus LICENSE and NOTICE) into `vendor/playwright`.
 * Vendored files are committed, so normal builds never touch the network.
 *
 * Usage: node scripts/sync-playwright.mjs [tag]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const DEFAULT_TAG = 'v1.66.1';
const ENTRY_POINTS = [
  'packages/injected/src/injectedScript.ts',
  'packages/isomorphic/locatorUtils.ts',
];
const SPARSE_PATHS = ['packages/injected/src', 'packages/isomorphic', 'packages/protocol/src'];

const engineRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vendorDir = path.join(engineRoot, 'vendor', 'playwright');

/**
 * Run git and return its trimmed output.
 * @param {string[]} args Arguments passed to git without a shell.
 * @param {string} [cwd] Working directory.
 * @returns {string} Standard output.
 */
function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/**
 * Clone the pinned tag, compute the file closure and replace the vendor directory.
 * @param {string} tag Playwright release tag.
 * @returns {Promise<void>} Resolves after vendor files and VERSION.json are written.
 */
async function main(tag) {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'playwright-src-'));
  try {
    git([
      '-c',
      'advice.detachedHead=false',
      'clone',
      '--quiet',
      '--depth=1',
      '--filter=blob:none',
      '--sparse',
      '--branch',
      tag,
      'https://github.com/microsoft/playwright.git',
      checkout,
    ]);
    git(['sparse-checkout', 'set', ...SPARSE_PATHS], checkout);

    const result = await esbuild.build({
      absWorkingDir: checkout,
      entryPoints: ENTRY_POINTS,
      bundle: true,
      write: false,
      outdir: 'out',
      metafile: true,
      platform: 'browser',
      loader: { '.css': 'text' },
      alias: aliases(checkout),
      logLevel: 'error',
    });

    fs.rmSync(vendorDir, { recursive: true, force: true });
    // esbuild reports `highlight.css?inline`; the query is not part of the file name.
    const inputs = Object.keys(result.metafile.inputs).map((file) => file.replace(/\?.*$/, ''));
    const files = [...new Set([...inputs, 'LICENSE', 'NOTICE'])].sort();
    for (const file of files) {
      const target = path.join(vendorDir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(checkout, file), target);
    }
    const commit = git(['rev-parse', 'HEAD'], checkout);
    fs.writeFileSync(
      path.join(vendorDir, 'VERSION.json'),
      `${JSON.stringify({ repository: 'microsoft/playwright', tag, commit, files }, null, 2)}\n`,
    );
    console.log(`Vendored ${files.length} files from ${tag} (${commit.slice(0, 10)})`);
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
}

/**
 * Path aliases used inside Playwright's sources.
 * @param {string} root Directory containing `packages/`.
 * @returns {Record<string, string>} esbuild alias map.
 */
function aliases(root) {
  return {
    '@isomorphic': path.join(root, 'packages/isomorphic'),
    '@injected': path.join(root, 'packages/injected/src'),
    '@protocol': path.join(root, 'packages/protocol/src'),
  };
}

await main(process.argv[2] ?? DEFAULT_TAG);
