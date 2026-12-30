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
 * @param {{port: number, extensions?: string[], headless?: boolean, packageRoot?: string, managed?: boolean, build?: string, config?: object, args?: string[]}} options
 *   MCP port and additional extension folders. `packageRoot` is another copy of the npm package to
 *   take the bridge from. `build` is a folder with an older `bridge` and `extension` to compare with. With `managed` the extension is loaded from the folder that the bridge
 *   keeps up to date, as after a normal installation. `config` is the content of the bridge's `config.json`. `args` are more switches for Chrome. Set
 *   HEADED=1 to see the browser.
 * @returns {Promise<object>} `cdp(method, params, sessionId)`, `profile`, `home`, `close()`. The
 *   bridge's process id is in `host.pid` in `home`.
 */
export async function launch({
  port,
  extensions = [],
  headless = !process.env.HEADED,
  packageRoot = path.join(repoRoot, 'packages/bridge'),
  managed = false,
  build,
  config,
  args = [],
}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-chrome-pro-e2e-'));
  const home = path.join(profile, 'bridge-home');
  fs.mkdirSync(home);
  if (config) fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
  const launcher = path.join(home, 'host.sh');
  const cli = path.join(build ? path.join(build, 'bridge') : packageRoot, 'dist/cli.js');
  // The popup looks for updates; npm must not go online for that in a test.
  fs.writeFileSync(
    launcher,
    `#!/bin/sh\necho $$ >'${home}/host.pid'\nexport npm_config_offline=true MCP_CHROME_PRO_HOME='${home}' MCP_CHROME_PRO_PORT=${port}\nexec '${process.execPath}' '${cli}' host 2>>'${home}/host.log'\n`,
    { mode: 0o755 },
  );
  let extension = build
    ? path.join(build, 'extension')
    : path.join(repoRoot, 'packages/extension/.output/chrome-mv3');
  if (managed) {
    extension = path.join(home, 'extension');
    fs.cpSync(path.join(packageRoot, 'dist/extension'), extension, { recursive: true });
    fs.writeFileSync(path.join(extension, 'managed.json'), '{}');
  }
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
  // Unpacked extensions are disabled unless developer mode is on. This is enough to load one, but
  // not for one that reloads itself, see `allowReload`.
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
      // Every new profile would download 40 MB of models for page classification and the like.
      '--disable-background-networking',
      '--disable-features=OptimizationGuideModelDownloading,OptimizationHints,OptimizationHintsFetching,OptimizationTargetPrediction',
      '--window-size=1280,900',
      ...(headless ? ['--headless=new'] : ['--window-position=4000,4000']),
      ...(process.env.CI ? ['--no-sandbox'] : []),
      ...args,
      'about:blank',
    ],
    // A process group of its own, so that `close` can also end the processes Chrome started.
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true },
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
    await endGroup(child.pid);
    // Not rmSync: it lists a folder only once, so its retries fail when a file was added meanwhile.
    await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    if (managed || packageRoot !== path.join(repoRoot, 'packages/bridge')) await allowReload(cdp);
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
 * End what is left of a process group and wait until it is gone. Chrome's network service, for
 * example, lives some milliseconds longer than the browser and still writes to the profile.
 * @param {number} group Id of the group, which is the process id of its first process.
 * @returns {Promise<void>} Resolves when no process is left; throws when one stays for 5 seconds.
 */
async function endGroup(group) {
  for (const end = Date.now() + 5000; ;) {
    try {
      process.kill(-group, 'SIGKILL');
    } catch (error) {
      // macOS answers EPERM while only processes are left that have ended but are not collected yet.
      if (error.code === 'ESRCH') return;
      if (error.code !== 'EPERM') throw error;
    }
    if (Date.now() > end) throw new Error(`Processes of Chrome (group ${group}) do not end`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Switch developer mode on in chrome://extensions, like a user does. Chrome does not trust the
 * setting in a file that was written by somebody else, and disables an extension that reloads.
 * @param {(method: string, params?: object, sessionId?: string) => Promise<any>} cdp Sends a command.
 */
async function allowReload(cdp) {
  const { targetId } = await cdp('Target.createTarget', { url: 'chrome://extensions/' });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  const expression =
    'chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }).then(() => true)';
  for (const end = Date.now() + 10_000; ;) {
    const reply = await cdp(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (reply.result?.value === true) break;
    if (Date.now() > end) throw new Error('Developer mode could not be switched on');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await cdp('Target.closeTarget', { targetId });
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
