/** Locations of files the bridge creates. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Folder for the launcher, settings and logs. */
export const dataDir =
  process.env.MCP_CHROME_PRO_HOME ?? path.join(os.homedir(), '.mcp-chrome-pro');

/** Folder for downloads, traces and recordings when no path is given. */
export const filesDir = path.join(dataDir, 'files');

/** The user's downloads folder; the only other place uploads may come from by default. */
export const downloadsDir = path.join(os.homedir(), 'Downloads');

/**
 * The extension that belongs to this bridge. Chrome loads it from here, so that an update only has
 * to replace the folder.
 */
export const extensionDir = path.join(dataDir, 'extension');

/**
 * Folder of the installed npm package. Links are followed, because the command is usually one.
 * @returns Absolute path of the folder with `package.json` and `dist`.
 */
export function packageRoot(): string {
  return path.resolve(path.dirname(fs.realpathSync(process.argv[1])), '..');
}

/** Settings file: port, token, and folders for uploads. */
export const configPath = path.join(dataDir, 'config.json');
