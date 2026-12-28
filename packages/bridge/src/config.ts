/** Bridge settings: environment variables first, then the settings file. */
import fs from 'node:fs';
import { DEFAULT_PORT } from '@mcp-chrome-pro/protocol';
import { configPath } from './paths';

export interface Config {
  port: number;
  /** Browser origins allowed to call the server; none by default. */
  allowedOrigins: string[];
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
 * Load the settings. A missing or broken settings file means defaults.
 */
export function loadConfig(): Config {
  let file: { port?: unknown; allowedOrigins?: unknown } = {};
  try {
    file = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    // Not installed yet, or edited by hand into something invalid.
  }
  const origins = process.env.MCP_CHROME_PRO_ALLOWED_ORIGINS?.split(',') ?? file.allowedOrigins;
  return {
    port: parsePort(process.env.MCP_CHROME_PRO_PORT) ?? parsePort(file.port) ?? DEFAULT_PORT,
    allowedOrigins: Array.isArray(origins)
      ? origins.map((origin) => String(origin).trim()).filter(Boolean)
      : [],
  };
}
