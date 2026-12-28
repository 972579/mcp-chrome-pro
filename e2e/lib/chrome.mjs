/**
 * Starts an isolated Chrome with the built extension and its own bridge. Nothing touches the
 * user's profile, browser windows or installed bridge.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOST_NAME = 'com.mcp_chrome_pro.bridge';

/**
 * Find a Chrome executable.
 * @returns {string} Path from CHROME_PATH or a usual location; throws when there is none.
 */
export function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ];
  const found = candidates.find((file) => file && fs.existsSync(file));
  if (!found) throw new Error('Chrome not found. Set CHROME_PATH.');
  return found;
}

/**
 * Launch Chrome in a temporary profile and load unpacked extensions through the debugging pipe.
 * @param {{port: number, extensions?: string[], headless?: boolean}} options MCP port and
 *   additional extension folders. Set HEADED=1 to see the browser.
 * @returns {Promise<object>} `cdp(method, params, sessionId)`, `profile`, `home`, `close()`. The
 *   bridge's process id is in `host.pid` in `home`.
 */
export async function launch({ port, extensions = [], headless = !process.env.HEADED }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-chrome-pro-e2e-'));
  const home = path.join(profile, 'bridge-home');
  fs.mkdirSync(home);
  const launcher = path.join(home, 'host.sh');
  const cli = path.join(repoRoot, 'packages/bridge/dist/cli.js');
  fs.writeFileSync(
    launcher,
    `#!/bin/sh\necho $$ >'${home}/host.pid'\nexport MCP_CHROME_PRO_HOME='${home}' MCP_CHROME_PRO_PORT=${port}\nexec '${process.execPath}' '${cli}' host 2>>'${home}/host.log'\n`,
    { mode: 0o755 },
  );
  const extension = path.join(repoRoot, 'packages/extension/.output/chrome-mv3');
  const identity = fs.readFileSync(
    path.join(repoRoot, 'packages/protocol/src/identity.ts'),
    'utf8',
  );
  const extensionId = /EXTENSION_ID = '([a-p]{32})'/.exec(identity)[1];
  fs.mkdirSync(path.join(profile, 'NativeMessagingHosts'));
  fs.writeFileSync(
    path.join(profile, 'NativeMessagingHosts', `${HOST_NAME}.json`),
    JSON.stringify({
      name: HOST_NAME,
      description: 'e2e',
      path: launcher,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${extensionId}/`],
    }),
  );
  // Unpacked extensions are disabled unless developer mode is on.
  fs.mkdirSync(path.join(profile, 'Default'));
  fs.writeFileSync(
    path.join(profile, 'Default', 'Preferences'),
    JSON.stringify({
      extensions: { ui: { developer_mode: true } },
      download: { default_directory: path.join(profile, 'downloads') },
    }),
  );

  const child = spawn(
    findChrome(),
    [
      `--user-data-dir=${profile}`,
      '--remote-debugging-pipe',
      '--enable-unsafe-extension-debugging',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--use-mock-keychain',
      '--password-store=basic',
      '--disable-component-update',
      '--window-size=1280,900',
      ...(headless ? ['--headless=new'] : ['--window-position=4000,4000']),
      ...(process.env.CI ? ['--no-sandbox'] : []),
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  );
  const pending = new Map();
  let buffer = '';
  let nextId = 0;
  child.stdio[4].on('data', (data) => {
    buffer += data;
    for (let end; (end = buffer.indexOf('\0')) >= 0;) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) entry?.reject(new Error(message.error.message));
      else entry?.resolve(message.result);
    }
  });
  const cdp = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      child.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const close = async () => {
    child.kill();
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
    child.kill('SIGKILL');
    await exited;
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    for (const folder of [extension, ...extensions])
      await cdp('Extensions.loadUnpacked', { path: folder });
    await waitForBridge(port);
  } catch (error) {
    const log = path.join(home, 'host.log');
    if (fs.existsSync(log)) console.error(fs.readFileSync(log, 'utf8'));
    await close();
    throw error;
  }
  return { cdp, profile, home, extensionId, close };
}

/**
 * Wait until the bridge answers.
 * @param {number} port MCP port.
 */
async function waitForBridge(port) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const ok = await fetch(`http://127.0.0.1:${port}/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return;
    if (Date.now() > deadline) throw new Error('The bridge did not start');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
