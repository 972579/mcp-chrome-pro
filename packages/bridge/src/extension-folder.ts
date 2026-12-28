/**
 * The folder Chrome loads the extension from. An extension cannot change its own files, so the
 * bridge keeps this folder at its own version; the extension then only has to reload itself.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { extensionDir, packageRoot } from './paths';

/** File that tells the extension that it was loaded from this folder and not from a download. */
const MARKER = 'managed.json';

/**
 * Read the version of an extension.
 * @param folder Folder with the extension.
 * @returns The version in its manifest, or undefined when there is no readable one.
 */
export function extensionVersion(folder: string = extensionDir): string | undefined {
  try {
    const { version } = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8'));
    return typeof version === 'string' ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the bridge made a folder, and so may replace or delete it.
 * @param folder Folder to look at.
 */
function isManaged(folder: string): boolean {
  return fs.existsSync(path.join(folder, MARKER));
}

/**
 * Put the extension that came with this package into its folder, unless that version is there
 * already. The files are copied next to the folder first and then change places with it, so Chrome
 * never finds half an extension. When that fails, the previous files come back.
 * @param source Extension in this package.
 * @param target Folder Chrome loads it from.
 * @returns What was done. Throws when files cannot be written, when the package contains no
 *   extension, and when the folder holds something else, which is left alone.
 */
export function syncExtension(
  source: string = path.join(packageRoot(), 'dist/extension'),
  target: string = extensionDir,
): 'created' | 'updated' | 'unchanged' {
  const version = extensionVersion(source);
  if (!version) throw new Error(`This package contains no extension: ${source}`);
  const present = extensionVersion(target);
  if (present === version && isManaged(target)) return 'unchanged';
  const exists = fs.existsSync(target);
  if (exists && !present && fs.readdirSync(target).length)
    throw new Error(`"${target}" contains something else. Move it away and try again.`);

  const id = randomBytes(6).toString('hex');
  const [draft, previous] = [`${target}.${id}.new`, `${target}.${id}.old`];
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.cpSync(source, draft, { recursive: true });
    fs.writeFileSync(path.join(draft, MARKER), `${JSON.stringify({ version })}\n`);
    if (exists) fs.renameSync(target, previous);
    try {
      fs.renameSync(draft, target);
    } catch (error) {
      if (exists) fs.renameSync(previous, target);
      throw error;
    }
  } finally {
    for (const folder of [draft, previous]) removeQuietly(folder);
  }
  return exists ? 'updated' : 'created';
}

/**
 * Delete a folder of this module. One that cannot be deleted does no harm where it is.
 * @param folder Folder to delete; may be missing.
 */
function removeQuietly(folder: string): void {
  try {
    fs.rmSync(folder, { recursive: true, force: true });
  } catch {
    // Something still has a file open, which happens on Windows.
  }
}

/**
 * Delete the extension's folder if the bridge made it.
 * @param target Folder Chrome loads the extension from.
 */
export function removeExtension(target: string = extensionDir): void {
  if (isManaged(target)) fs.rmSync(target, { recursive: true, force: true });
}
