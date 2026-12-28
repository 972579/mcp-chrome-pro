/** `mcp-chrome-pro doctor`: checks each link of the chain and says how to fix the first broken one. */
import fs from 'node:fs';
import { loadConfig } from './config';
import { knownBrowsers, manifestPath } from './install';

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

  const { port } = loadConfig();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(2000),
    });
    const health = (await response.json()) as { ok?: boolean; version?: string };
    if (!health.ok || !health.version) throw new Error('unexpected answer');
    report(true, `bridge ${health.version} is running, MCP address: http://127.0.0.1:${port}/mcp`);
    return 0;
  } catch {
    report(false, `nothing answers on http://127.0.0.1:${port}`);
    console.log(
      '      Open Chrome, check that the MCP Chrome Pro extension is enabled, and click its icon.',
    );
    return 1;
  }
}
