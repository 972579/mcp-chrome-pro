/** File work the extension cannot do itself. */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { BridgeRequests } from '@mcp-chrome-pro/protocol';
import { loadConfig } from './config';
import { downloadPublicUrl } from './network-security';
import { dataDir, filesDir } from './paths';

/**
 * Reduce a file name to its last segment without characters that are special in paths.
 * @param name Suggested name.
 * @param fallback Name used when nothing is left.
 */
export function safeName(name: string | undefined, fallback: string): string {
  const base = path.basename((name ?? '').replace(/\\/g, '/')).replace(/[\0-\x1f<>:"|?*]/g, '_');
  return base && base !== '.' && base !== '..' ? base : fallback;
}

/** What the extension saves: screenshots, recordings and traces. */
const SAVED_TYPES = /\.(png|jpe?g|gif|json|json\.gz)$/i;

/**
 * Error for a save that would replace a file.
 * @param target Absolute path of the file that is there.
 */
function existsError(target: string): Error {
  return new Error(`"${target}" already exists and is not replaced. Choose another file name.`);
}

/**
 * Check a file name before the content is ready, so that a recording is not lost to a bad name.
 * @param params File name as for `saveFile`.
 * @returns Nothing; rejects for absolute paths with another file type and for existing files.
 */
export async function checkTarget({
  name,
}: BridgeRequests['checkTarget']['params']): Promise<null> {
  if (!path.isAbsolute(name)) return null;
  if (!SAVED_TYPES.test(name)) {
    throw new Error(`Cannot save to "${name}": use a .png, .jpg, .gif or .json file`);
  }
  const taken = await fs.lstat(name).then(
    () => true,
    () => false,
  );
  if (taken) throw existsError(path.normalize(name));
  return null;
}

/**
 * Write bytes to a new file. An absolute name is used as given, but only for media and trace file
 * types, and never replaces a file: the caller is a model, which may have been misled by a page.
 * Anything else goes into a new folder under the bridge's files folder.
 * @param params File name and base64 content.
 * @returns Absolute path of the file; rejects when it exists already.
 */
export async function saveFile({
  name,
  base64,
}: BridgeRequests['saveFile']['params']): Promise<{ path: string }> {
  await checkTarget({ name });
  const target = path.isAbsolute(name)
    ? path.normalize(name)
    : path.join(filesDir, randomBytes(6).toString('hex'), safeName(name, 'file'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  // `wx` fails for existing files and links, even for one that appeared since the check.
  await fs
    .writeFile(target, Buffer.from(base64, 'base64'), { mode: 0o600, flag: 'wx' })
    .catch((error: NodeJS.ErrnoException) => {
      throw error.code === 'EEXIST' ? existsError(target) : error;
    });
  return { path: target };
}

/**
 * Download a public URL so it can be uploaded to a page.
 * @param params Address and an optional file name.
 * @returns Absolute path of the downloaded file.
 */
export async function fetchFile({
  url,
  name,
}: BridgeRequests['fetchFile']['params']): Promise<{ path: string }> {
  const bytes = await downloadPublicUrl(url);
  return saveFile({
    name: safeName(name ?? new URL(url).pathname, 'download'),
    base64: bytes.toString('base64'),
  });
}

/**
 * Whether a path is below a folder.
 * @param file Absolute path.
 * @param folder Absolute path of the folder.
 */
function isInside(file: string, folder: string): boolean {
  const relative = path.relative(folder, file);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * Follow the links in a path.
 * @param file Absolute path. What does not exist is kept as it is below the part that does.
 * @returns The path without links.
 */
async function realPath(file: string): Promise<string> {
  const real = await fs.realpath(file).catch(() => undefined);
  const parent = path.dirname(file);
  if (real !== undefined || parent === file) return real ?? file;
  return path.join(await realPath(parent), path.basename(file));
}

/**
 * Check that a local file can be uploaded. Only files in the bridge's files folder and in folders
 * the user allowed can be, so a page that misleads the model cannot get at keys or documents
 * elsewhere. Links are followed first. The bridge's own folder with the token always stays closed,
 * also when a folder around it is allowed.
 * @param params Absolute path.
 * @param folders Folders the user allowed; from the settings by default.
 * @returns The real path; rejects for relative paths, folders, missing files and files elsewhere.
 */
export async function checkFile(
  { path: file }: BridgeRequests['checkFile']['params'],
  folders: string[] = loadConfig().uploadDirs,
): Promise<{ path: string }> {
  if (!path.isAbsolute(file)) throw new Error(`Use an absolute path, got "${file}"`);
  const [target, own, ownFiles, ...allowed] = await Promise.all(
    [path.normalize(file), dataDir, filesDir, ...folders].map(realPath),
  );
  const isAllowed =
    isInside(target, ownFiles) ||
    (!isInside(target, own) && allowed.some((folder) => isInside(target, folder)));
  // Checked before anything else, so the answer does not tell whether a file elsewhere exists.
  if (!isAllowed) {
    throw new Error(
      `Uploads from "${path.dirname(file)}" are not allowed, only from: ${[filesDir, ...folders].join(', ')}. The user can allow another folder with: mcp-chrome-pro install --upload-dir <folder>`,
    );
  }
  const real = await fs.realpath(file).catch(() => {
    throw new Error(`File not found: ${file}`);
  });
  // The links may have changed since the check.
  if (real !== target) throw new Error(`File not found: ${file}`);
  if (!(await fs.stat(real)).isFile()) throw new Error(`Not a file: ${file}`);
  return { path: real };
}
