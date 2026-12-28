import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { McpClient } from '../lib/mcp.mjs';
import { fakeNpm } from '../lib/npm.mjs';
import { openPopup } from '../lib/popup.mjs';
import { useBrowser } from '../lib/setup.mjs';

const npm = fakeNpm();
npm.publish({ latest: '9.0.0', error: 'permission denied' });
const b = useBrowser(12436, undefined, { packageRoot: npm.packageRoot, managed: true });
after(() => npm.remove());

const versions = (extension, bridge = extension) =>
  `document.getElementById('versions').textContent === 'Extension ${extension} · Bridge ${bridge}'`;
const { version } = JSON.parse(fs.readFileSync(path.join(npm.packageRoot, 'package.json'), 'utf8'));
const hostPid = () => fs.readFileSync(path.join(b.chrome.home, 'host.pid'), 'utf8');

/** Wait until the extension reloaded, which closes the popup, and show the new one. */
async function reopened(popup) {
  for (const end = Date.now() + 15_000; await popup.isOpen();) {
    if (Date.now() > end) assert.fail(await popup.evaluate('document.body.innerText'));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return openPopup(b.chrome);
}

test('a failed update says what to do and leaves the old version working', async () => {
  const popup = await openPopup(b.chrome);
  await popup.press('Update to 9.0.0');
  await popup.shows('The update did not work.');
  await popup.shows('permission denied');
  await popup.shows('npm install -g mcp-chrome-pro@9.0.0');
  await popup.until(versions(version));
  assert.equal(await b.mcp.run('return 1 + 1'), 2);
  await popup.close();
});

test('opening the popup again does not ask npm again', async () => {
  const checks = () => npm.calls().filter(([command]) => command === 'view').length;
  const before = checks();
  const popup = await openPopup(b.chrome);
  await popup.until(versions(version));
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(checks(), before);
  await popup.press('Check for updates');
  await popup.press('Update to 9.0.0');
  assert.equal(checks(), before + 1);
  await popup.shows('permission denied');
  await popup.close();
});

test('one click updates the bridge and the extension', async () => {
  npm.publish({ latest: '9.0.0' });
  const pid = hostPid();
  let popup = await openPopup(b.chrome);
  await popup.press('Check for updates');
  await popup.press('Update to 9.0.0');
  popup = await reopened(popup);
  await popup.until(versions('9.0.0'));
  assert.notEqual(hostPid(), pid);
  await popup.press('Check for updates');
  await popup.shows('Up to date');
  const install = npm.calls().findLast(([command]) => command === 'install');
  assert.deepEqual(install.slice(0, 3), ['install', '--global', 'mcp-chrome-pro@9.0.0']);
  assert.equal(await (await new McpClient(b.port).connect()).run('return 1 + 1'), 2);
  await popup.close();
});

test('an update waits for consent while a script runs, and then lets no other one start', async () => {
  npm.publish({ latest: '9.1.0', ms: 1500 });
  // The update before ended the first session; `open` uses this one, too.
  b.mcp = await new McpClient(b.port).connect();
  const tab = await b.open('/');
  const script = b.mcp
    .call('run', { code: 'await page.waitForTimeout(20000)', tab, timeoutMs: 30_000 })
    .catch((error) => error);
  let popup = await openPopup(b.chrome);
  await popup.press('Check for updates');
  await popup.press('Update to 9.1.0');
  await popup.shows('A script is running. The update would stop it.');
  await popup.until(versions('9.0.0'));
  assert.ok(!npm.calls().some((args) => args.includes('mcp-chrome-pro@9.1.0')));

  await popup.press('Update anyway');
  await popup.shows('Updating…');
  const refused = await (await new McpClient(b.port).connect()).call('tabs');
  assert.match(refused.text, /is being updated/);
  popup = await reopened(popup);
  await popup.until(versions('9.1.0'));
  await script;
  assert.equal(await (await new McpClient(b.port).connect()).run('return 1 + 1'), 2);
});
