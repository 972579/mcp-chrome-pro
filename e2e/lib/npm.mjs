/** A global npm installation in a temporary folder, with an npm that only pretends. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repoRoot } from './chrome.mjs';

/** Stands in for npm: answers `view` and makes the installed package look like the new version. */
const NPM = `
const fs = require('node:fs');
const path = require('node:path');
const modules = path.resolve(__dirname, '../..');
const args = process.argv.slice(2);
fs.appendFileSync(path.join(modules, 'npm.log'), JSON.stringify(args) + '\\n');
const { latest, notes, error, ms = 0 } = JSON.parse(fs.readFileSync(path.join(modules, 'npm.json'), 'utf8'));
// Like npm: an object for several fields, but the bare value when only one of them exists.
if (args[0] === 'view') console.log(JSON.stringify(notes && args.includes('releaseNotes') ? { version: latest, releaseNotes: notes } : latest));
else setTimeout(install, ms);

function install() {
  if (error) {
    console.error('npm error code EACCES\\nnpm error ' + error);
    process.exit(1);
  }
  const root = path.join(modules, 'mcp-chrome-pro');
  const old = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const replace = (file) =>
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll(JSON.stringify(old), JSON.stringify(latest)));
  replace(path.join(root, 'package.json'));
  replace(path.join(root, 'dist/extension/manifest.json'));
  const chunks = path.join(root, 'dist/chunks');
  for (const name of fs.readdirSync(chunks)) replace(path.join(chunks, name));
}
`;

/**
 * Create the installation with the built bridge and extension in it.
 * @returns {{packageRoot: string, publish: (release: {latest: string, notes?: object, error?: string, ms?: number}) => void, calls: () => string[][], remove: () => void}}
 *   `publish` sets the newest version, and optionally its notes and the error or the duration of
 *   installing it.
 *   `calls` lists the arguments of every npm call.
 */
export function fakeNpm() {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-chrome-pro-npm-'));
  const modules = path.join(prefix, 'lib/node_modules');
  const packageRoot = path.join(modules, 'mcp-chrome-pro');
  const built = path.join(repoRoot, 'packages/bridge');
  for (const name of ['package.json', 'dist'])
    fs.cpSync(path.join(built, name), path.join(packageRoot, name), { recursive: true });
  fs.mkdirSync(path.join(modules, 'npm/bin'), { recursive: true });
  fs.writeFileSync(path.join(modules, 'npm/bin/npm-cli.js'), NPM);
  const log = path.join(modules, 'npm.log');
  return {
    packageRoot,
    publish: (release) => fs.writeFileSync(path.join(modules, 'npm.json'), JSON.stringify(release)),
    calls: () =>
      fs.existsSync(log)
        ? fs
            .readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [],
    remove: () => fs.rmSync(prefix, { recursive: true, force: true }),
  };
}
