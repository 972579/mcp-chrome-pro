/** File work the extension cannot do itself. */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { BridgeRequests } from '@mcp-chrome-pro/protocol';
import { downloadPublicUrl } from './network-security';
import { filesDir } from './paths';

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
 * Write bytes to a file. An absolute name is used as given and replaces an existing file, because
 * the caller chose it; only media and trace file types are accepted there, so a wrong path cannot
 * overwrite documents or settings. Anything else goes into a new folder under the bridge's files folder.
 * @param params File name and base64 content.
 * @returns Absolute path of the file.
 */
export async function saveFile({
  name,
  base64,
}: BridgeRequests['saveFile']['params']): Promise<{ path: string }> {
  if (path.isAbsolute(name) && !SAVED_TYPES.test(name)) {
    throw new Error(`Cannot save to "${name}": use a .png, .jpg, .gif or .json file`);
  }
  const target = path.isAbsolute(name)
    ? path.normalize(name)
    : path.join(filesDir, randomBytes(6).toString('hex'), safeName(name, 'file'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, Buffer.from(base64, 'base64'), { mode: 0o600 });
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
 * Check that a local file can be uploaded.
 * @param params Absolute path.
 * @returns The real path; rejects for relative paths, folders and missing files.
 */
export async function checkFile({
  path: file,
}: BridgeRequests['checkFile']['params']): Promise<{ path: string }> {
  if (!path.isAbsolute(file)) throw new Error(`Use an absolute path, got "${file}"`);
  const real = await fs.realpath(file).catch(() => {
    throw new Error(`File not found: ${file}`);
  });
  if (!(await fs.stat(real)).isFile()) throw new Error(`Not a file: ${file}`);
  return { path: real };
}
