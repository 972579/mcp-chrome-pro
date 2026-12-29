/**
 * Vendor the part of Chrome DevTools that knows which declarations have no effect in a layout.
 *
 * Copies the files from the npm package `chrome-devtools-frontend`, a development dependency that
 * Google publishes from the sources of DevTools. They are committed, so that builds do not need the
 * package. What they import from the rest of DevTools comes from src/devtools-shims.ts.
 *
 * Usage: node scripts/sync-devtools.mjs, after changing the version in package.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'node_modules/chrome-devtools-frontend');
const target = path.join(root, 'vendor/devtools');
const FILES = [
  'LICENSE',
  'front_end/panels/elements/CSSRuleValidator.ts',
  'front_end/panels/elements/CSSRuleValidatorHelper.ts',
];

fs.rmSync(target, { recursive: true, force: true });
for (const file of FILES) {
  fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
  fs.copyFileSync(path.join(source, file), path.join(target, file));
}
const { version, gitHead } = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
fs.writeFileSync(
  path.join(target, 'VERSION.json'),
  `${JSON.stringify({ package: 'chrome-devtools-frontend', version, commit: gitHead, files: FILES }, null, 2)}\n`,
);
console.log(`Vendored ${FILES.length} files from chrome-devtools-frontend ${version}`);
