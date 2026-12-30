/**
 * Finds and installs new versions of this npm package. Runs the user's own npm, so its registry,
 * proxy and folders apply, and npm checks what it downloads. Only the extension's popup gets here:
 * no MCP tool can start an update.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  isNewer,
  isRelease,
  PACKAGE_NAME,
  type ReleaseNotes,
  type UpdateInfo,
} from '@mcp-chrome-pro/protocol';
import { version as ownVersion } from '../package.json';
import { packageRoot } from './paths';

const CHECK_TIMEOUT_MS = 20_000;
const INSTALL_TIMEOUT_MS = 120_000;

/** The popup is small and shows only the main points: how many, and how long each may be. */
const MAX_NOTES = 4;
const MAX_NOTE_CHARS = 100;

/** Where this package and Node.js are; tests use other places. */
export interface Place {
  /** Folder of this package. */
  root: string;
  /** Path of the Node.js executable. */
  node: string;
  platform: NodeJS.Platform;
}

/**
 * The place this process runs from.
 */
function here(): Place {
  return { root: packageRoot(), node: process.execPath, platform: process.platform };
}

/**
 * Find the folder that `npm install -g` installed this package into.
 * @param place Where the package is.
 * @returns npm's prefix; undefined for a package that npm did not install globally, such as one from
 *   pnpm, yarn, npx or a checkout. npm would then add a second copy and not replace this one.
 */
export function npmPrefix({ root, platform }: Place): string | undefined {
  const modules = path.dirname(root);
  if (path.basename(root) !== PACKAGE_NAME || path.basename(modules) !== 'node_modules')
    return undefined;
  const parent = path.dirname(modules);
  // Projects, npx and the global folders of yarn and bun have one here; npm's own does not.
  if (fs.existsSync(path.join(parent, 'package.json'))) return undefined;
  if (platform === 'win32') return parent;
  return path.basename(parent) === 'lib' ? path.dirname(parent) : undefined;
}

/**
 * Find npm's script. It is started with this Node.js and not through the `npm` command, because
 * Chrome gives the bridge a PATH that usually contains neither.
 * @param place Where the package and Node.js are.
 * @returns Path of the script, or undefined when npm is not in a usual place.
 */
export function findNpm({ root, node, platform }: Place): string | undefined {
  const beside = path.dirname(node);
  return [
    path.dirname(root),
    platform === 'win32'
      ? path.join(beside, 'node_modules')
      : path.join(beside, '../lib/node_modules'),
  ]
    .map((modules) => path.join(modules, 'npm/bin/npm-cli.js'))
    .find((file) => fs.existsSync(file));
}

/**
 * Whether files can be created and deleted in a folder.
 * @param folder Folder to check. On Windows this only finds out whether it exists.
 */
function isWritable(folder: string): boolean {
  try {
    fs.accessSync(folder, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Decide how a version can be installed.
 * @param version Version to install.
 * @param place Where the package and Node.js are.
 * @returns Whether the bridge can do it by itself, and the command for the user if not.
 */
export function installation(
  version: string,
  place: Place = here(),
): Pick<UpdateInfo, 'automatic' | 'command'> {
  const prefix = npmPrefix(place);
  const spec = `${PACKAGE_NAME}@${version}`;
  if (!prefix) {
    const pnpm = place.root.split(path.sep).includes('.pnpm');
    return { automatic: false, command: pnpm ? `pnpm add -g ${spec}` : `npm install -g ${spec}` };
  }
  const writable = isWritable(path.dirname(place.root)) && isWritable(place.root);
  const sudo = writable || place.platform === 'win32' ? '' : 'sudo ';
  return {
    automatic: writable && findNpm(place) !== undefined,
    command: `${sudo}npm install -g ${spec}`,
  };
}

/**
 * Pick the reason out of npm's error output.
 * @param output What npm wrote to stderr.
 * @returns Its first lines without npm's prefix and the hint about the log file; may be empty.
 */
export function npmReason(output: string): string {
  return output
    .split('\n')
    .map((line) => /^npm (?:error|ERR!) ?(.*)$/.exec(line.trim())?.[1].trim() ?? '')
    .filter((line) => line && !/complete log|^\S*_logs\S*$/i.test(line))
    .slice(0, 3)
    .join(' ');
}

/**
 * Run npm.
 * @param args Arguments for npm.
 * @param timeout Time limit in milliseconds.
 * @param place Where the package and Node.js are.
 * @returns What it wrote to stdout; rejects with a readable reason when it fails.
 */
function runNpm(args: string[], timeout: number, place: Place): Promise<string> {
  const npm = findNpm(place);
  if (!npm) return Promise.reject(new Error('npm was not found next to Node.js.'));
  const env = {
    ...process.env,
    PATH: [path.dirname(place.node), process.env.PATH].filter(Boolean).join(path.delimiter),
  };
  return new Promise((resolve, reject) => {
    // Its output is collected here: this process's stdout belongs to the connection with Chrome.
    execFile(
      place.node,
      [npm, ...args],
      { env, timeout, cwd: path.dirname(npm), windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) resolve(stdout);
        else if (error.killed) reject(new Error(`npm took longer than ${timeout / 1000} seconds.`));
        else reject(new Error(npmReason(stderr) || error.message));
      },
    );
  });
}

/**
 * Read what a version says about itself. It is published as `releaseNotes` in the package.json of this
 * package, so it comes from the same registry as the version and needs no other service.
 * @param published The field as npm returned it, which can be anything.
 * @returns The main points, shortened to what the popup has room for. A language without any gets
 *   those of the other one; undefined when there are none at all.
 */
export function readNotes(published: unknown): ReleaseNotes | undefined {
  const lines = (language: keyof ReleaseNotes): string[] => {
    const list = (published as Partial<Record<string, unknown>> | null | undefined)?.[language];
    return (Array.isArray(list) ? list : [])
      .filter((line) => typeof line === 'string')
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, MAX_NOTES)
      .map((line) =>
        line.length > MAX_NOTE_CHARS ? `${line.slice(0, MAX_NOTE_CHARS - 1).trimEnd()}…` : line,
      );
  };
  const en = lines('en');
  const zh = lines('zh');
  if (!en.length && !zh.length) return undefined;
  return { en: en.length ? en : zh, zh: zh.length ? zh : en };
}

/**
 * Ask npm for the newest version and what is new in it. Contacts the registry that npm is set up for.
 * @param place Where the package and Node.js are.
 * @returns The version, its notes if it has any, and how it can be installed; rejects when npm cannot
 *   tell the version.
 */
export async function checkUpdate(place: Place = here()): Promise<UpdateInfo> {
  const args = ['view', `${PACKAGE_NAME}@latest`, 'version', 'releaseNotes', '--json'];
  const answer: unknown = JSON.parse(await runNpm(args, CHECK_TIMEOUT_MS, place));
  // Of a version without notes npm prints only the number, not an object with one field.
  const { version: latest, releaseNotes } = (
    answer && typeof answer === 'object' ? answer : { version: answer }
  ) as { version?: unknown; releaseNotes?: unknown };
  if (!isRelease(latest)) throw new Error('npm returned no version.');
  return { latest, notes: readNotes(releaseNotes), ...installation(latest, place) };
}

/**
 * Replace this package on disk by a newer version. The running process keeps its old code and has
 * to be started anew afterwards.
 * @param version Version to install; must be newer than this one.
 * @param place Where the package and Node.js are.
 * @returns Nothing; rejects when nothing was or can be installed. npm then keeps the old version.
 */
export async function installUpdate(version: string, place: Place = here()): Promise<void> {
  // Also keeps anything but a plain version out of npm's arguments.
  if (!isNewer(version, ownVersion)) throw new Error(`${version} is not newer than ${ownVersion}.`);
  const prefix = npmPrefix(place);
  if (!prefix) throw new Error('This copy was not installed with "npm install -g".');
  const args = ['install', '--global', `${PACKAGE_NAME}@${version}`, '--prefix', prefix];
  // The version may be newer than npm's cache, and it may need a newer Node.js than this one.
  args.push('--prefer-online', '--engine-strict', '--ignore-scripts', '--no-audit', '--no-fund');
  await runNpm(args, INSTALL_TIMEOUT_MS, place);
  const manifest = JSON.parse(fs.readFileSync(path.join(place.root, 'package.json'), 'utf8'));
  if (manifest.version !== version)
    throw new Error(`npm finished, but version ${manifest.version} is still installed.`);
}
