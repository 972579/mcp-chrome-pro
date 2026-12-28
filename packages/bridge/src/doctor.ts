/** `mcp-chrome-pro doctor`: checks each link of the chain and says how to fix the first broken one. */
import fs from 'node:fs';
import { version } from '../package.json';
import { loadConfig, readToken } from './config';
import { extensionVersion } from './extension-folder';
import { knownBrowsers, manifestPath } from './install';
import { extensionDir } from './paths';

/**
 * Print the state of the installation.
 * @returns 0 when everything works, 1 otherwise.
 */
export async function doctor(): Promise<number> {
  const report = (ok: boolean, text: string) => console.log(`${ok ? 'ok  ' : 'FAIL'}  ${text}`);
  const registered = knownBrowsers().filter((browser) => fs.existsSync(manifestPath(browser)));
  report(
    registered.length > 0,
    `native host registered with: ${registered.map((b) => b.name).join(', ') || 'no browser'}`,
  );
  if (!registered.length) {
    console.log('      Run: mcp-chrome-pro install');
    return 1;
  }

  const { path: launcher } = JSON.parse(fs.readFileSync(manifestPath(registered[0]), 'utf8')) as {
    path: string;
  };
  const launcherText = fs.existsSync(launcher) ? fs.readFileSync(launcher, 'utf8') : '';
  const targets = [...launcherText.matchAll(/['"]([^'"]+)['"]/g)]
    .map((match) => match[1])
    .slice(0, 2);
  const missing = launcherText ? targets.find((file) => !fs.existsSync(file)) : launcher;
  report(
    !missing,
    missing ? `launcher points to a missing file: ${missing}` : 'launcher is up to date',
  );
  if (missing) {
    console.log('      Node.js or this package moved. Run: mcp-chrome-pro install');
    return 1;
  }

  const present = extensionVersion();
  if (present === version) report(true, `extension ${version} is in ${extensionDir}`);
  else if (present) report(false, `${extensionDir} has extension ${present} instead of ${version}`);
  else report(false, `the extension is missing in ${extensionDir}`);
  if (present !== version) {
    console.log('      Run: mcp-chrome-pro install');
    return 1;
  }

  let token: string | undefined;
  try {
    token = readToken();
  } catch (error) {
    report(false, (error as Error).message);
    return 1;
  }
  const { port } = loadConfig();
  const health = await askHealth(port);
  if (!health) {
    report(false, `nothing answers on http://127.0.0.1:${port}`);
    console.log(
      '      Open Chrome, check that the MCP Chrome Pro extension is enabled, and click its icon.',
    );
    return 1;
  }
  report(true, `bridge ${health.version} is running, MCP address: http://127.0.0.1:${port}/mcp`);
  if (health.version !== version) {
    report(false, `version ${version} is installed, but the running bridge is another one`);
    console.log('      Restart Chrome.');
    return 1;
  }
  if (token && !health.auth) {
    report(false, 'the running bridge does not ask for the token yet');
    console.log('      It was started by an older version. Restart Chrome.');
    return 1;
  }
  report(
    true,
    token
      ? 'clients need the token; show it with: mcp-chrome-pro auth'
      : 'every program on this computer can connect; to require a token: mcp-chrome-pro auth on',
  );
  return 0;
}

/** What a running bridge says about itself. */
export interface Health {
  version: string;
  /** Whether it requires a token; versions that cannot do that leave it out. */
  auth?: boolean;
}

/**
 * Ask the running bridge for its state.
 * @param port MCP port.
 * @returns The answer, or undefined when no bridge answers there within two seconds.
 */
export async function askHealth(port: number): Promise<Health | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(2000),
    });
    const health = (await response.json()) as Partial<Health> & { ok?: boolean };
    return health.ok && health.version ? (health as Health) : undefined;
  } catch {
    return undefined;
  }
}
