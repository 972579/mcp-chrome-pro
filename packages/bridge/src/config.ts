/** Bridge settings: environment variables first, then the settings file. */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { DEFAULT_PORT, RUN_LIMITS } from '@mcp-chrome-pro/protocol';
import { configPath, dataDir, downloadsDir } from './paths';

export interface Config {
  port: number;
  /** Browser origins allowed to call the server; none by default. */
  allowedOrigins: string[];
  /** Folders, besides the bridge's own files folder, whose files may be uploaded to pages. */
  uploadDirs: string[];
  /** Whether results tell where the time went. For finding out why a page is slow. */
  timing: boolean;
  /** How long one tool call takes at most. For clients that give up earlier than most. */
  callMs: number;
}

/** Limits of `callSeconds`. A shorter call hardly gets anything done, a longer one helps no client. */
const CALL_SECONDS = { min: 5, max: 280 };

/** Content of the settings file. It may be edited by hand, so nothing about the values is certain. */
interface Settings {
  port?: unknown;
  allowedOrigins?: unknown;
  uploadDirs?: unknown;
  timing?: unknown;
  callSeconds?: unknown;
  /** Token that clients must send; authentication is off without it. */
  token?: unknown;
}

/**
 * Read a port number.
 * @param value Raw value.
 * @returns The port, or undefined when it is not a valid one.
 */
export function parsePort(value: unknown): number | undefined {
  const port = Number(value);
  return value !== undefined && value !== '' && Number.isInteger(port) && port > 0 && port < 65_536
    ? port
    : undefined;
}

/**
 * Read the settings file.
 * @returns Its content, empty when there is no file; throws when it cannot be read or understood.
 */
function readSettings(): Settings {
  let text: string;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const settings: unknown = JSON.parse(text);
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings))
    throw new Error('it is not a JSON object');
  return settings;
}

/**
 * Change some settings and keep the others. The file is replaced in one step, so a running bridge
 * never reads half of it, and only the user can read it, because it may contain the token.
 * @param change Settings to set; `undefined` removes one. Throws when the present file is broken,
 *   instead of dropping what is in it.
 */
export function saveSettings(change: Settings): void {
  let settings: Settings;
  try {
    settings = { ...readSettings(), ...change };
  } catch (error) {
    throw new Error(`Cannot change ${configPath}: ${(error as Error).message}`);
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const draft = `${configPath}.${randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(draft, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(draft, configPath);
}

/**
 * Load the settings. A missing or broken settings file means those of a fresh installation. The
 * token is not among them, because that would let everyone in; see `readToken`.
 */
export function loadConfig(): Config {
  let file: Settings = {};
  try {
    file = readSettings();
  } catch {
    // Edited by hand into something invalid.
  }
  const origins = process.env.MCP_CHROME_PRO_ALLOWED_ORIGINS?.split(',') ?? file.allowedOrigins;
  return {
    port: parsePort(process.env.MCP_CHROME_PRO_PORT) ?? parsePort(file.port) ?? DEFAULT_PORT,
    allowedOrigins: Array.isArray(origins)
      ? origins.map((origin) => String(origin).trim()).filter(Boolean)
      : [],
    uploadDirs: Array.isArray(file.uploadDirs)
      ? file.uploadDirs.filter((folder): folder is string => typeof folder === 'string')
      : [downloadsDir],
    timing: file.timing === true,
    callMs:
      typeof file.callSeconds === 'number' && Number.isFinite(file.callSeconds)
        ? Math.min(Math.max(file.callSeconds, CALL_SECONDS.min), CALL_SECONDS.max) * 1000
        : RUN_LIMITS.callMs,
  };
}

/**
 * Read the token that clients must send. Read again for every request, so that switching
 * authentication on or off takes effect at once.
 * @returns The token, or undefined when the user did not switch authentication on. Throws when the
 *   file is broken: it may have required a token, so nobody may be let in on a guess.
 */
export function readToken(): string | undefined {
  try {
    const { token } = readSettings();
    if (token === undefined) return undefined;
    if (typeof token === 'string' && token.trim()) return token.trim();
    throw new Error('"token" must be a text that is not empty');
  } catch (error) {
    throw new Error(
      `Access is closed, because the settings cannot be read. Fix or delete ${configPath}: ${(error as Error).message}`,
    );
  }
}

/**
 * Make a new random token.
 * @returns 256 random bits as text that is safe in headers and shell commands.
 */
export function createToken(): string {
  return randomBytes(32).toString('base64url');
}
