/** Build everything and collect the release files in `release/`: extension zip and npm package. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'release');
const run = (command, args, cwd = root) =>
  execFileSync(command, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
const version = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')).version;

const versions = [
  'package.json',
  'packages/bridge/package.json',
  'packages/extension/package.json',
].map(version);
if (new Set(versions).size !== 1) throw new Error(`Versions differ: ${versions.join(', ')}`);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);
run('pnpm', ['build']);
const built = path.join(root, 'packages/extension/.output/chrome-mv3');
const { key } = JSON.parse(fs.readFileSync(path.join(built, 'manifest.json'), 'utf8'));
// The bridge updates the extension from its own copy, so an old one would never reach anybody.
const bundled = version('packages/bridge/dist/extension/manifest.json');
if (bundled !== versions[0]) throw new Error(`The npm package contains extension ${bundled}`);
// PKCS#8 private keys start with a version number, public keys with an algorithm sequence.
if (Buffer.from(key, 'base64')[4] !== 0x30) throw new Error('manifest.key is not a public key');
run('zip', ['-qr', path.join(out, `mcp-chrome-pro-extension-${versions[0]}.zip`), '.'], built);
run('npm', ['pack', '--pack-destination', out], path.join(root, 'packages/bridge'));
console.log(
  fs
    .readdirSync(out)
    .map((name) => `${name}  ${(fs.statSync(path.join(out, name)).size / 1024).toFixed(0)} KB`)
    .join('\n'),
);
