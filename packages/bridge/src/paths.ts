/** Locations of files the bridge creates. */
import os from 'node:os';
import path from 'node:path';

/** Folder for the launcher, settings and logs. */
export const dataDir =
  process.env.MCP_CHROME_PRO_HOME ?? path.join(os.homedir(), '.mcp-chrome-pro');

/** Folder for downloads, traces and recordings when no path is given. */
export const filesDir = path.join(dataDir, 'files');

/** The user's downloads folder; the only other place uploads may come from by default. */
export const downloadsDir = path.join(os.homedir(), 'Downloads');

/** Settings file: port, token, and folders for uploads. */
export const configPath = path.join(dataDir, 'config.json');
