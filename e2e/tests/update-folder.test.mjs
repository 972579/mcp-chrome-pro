import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { McpClient } from '../lib/mcp.mjs';
import { fakeNpm } from '../lib/npm.mjs';
import { openPopup } from '../lib/popup.mjs';
import { useBrowser } from '../lib/setup.mjs';

const npm = fakeNpm();
npm.publish({ latest: '9.0.0' });
const b = useBrowser(12437, undefined, { packageRoot: npm.packageRoot });
after(() => npm.remove());

/** Do what `npm install -g` and `mcp-chrome-pro install` do, except for the registration. */
function replaceVersion(from, to) {
  const replace = (file) =>
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll(`"${from}"`, `"${to}"`));
  const chunks = path.join(npm.packageRoot, 'dist/chunks');
  for (const name of fs.readdirSync(chunks)) replace(path.join(chunks, name));
  replace(path.join(npm.packageRoot, 'dist/extension/manifest.json'));
  replace(path.join(b.chrome.home, 'extension/manifest.json'));
}

test('an extension from another folder is told once where to load it from', async () => {
  const folder = path.join(b.chrome.home, 'extension');
  let popup = await openPopup(b.chrome);
  await popup.press('Update to 9.0.0');
  await popup.shows('Chrome loads this extension from another folder');
  await popup.shows(folder);
  // Reloading would not help, so it must not be tried, let alone again and again.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.ok(await popup.isOpen());
  assert.match(await popup.evaluate('document.body.innerText'), /Bridge 9\.0\.0/);

  await b.chrome.cdp('Extensions.loadUnpacked', { path: folder });
  popup = await openPopup(b.chrome);
  await popup.shows('Extension 9.0.0 · Bridge 9.0.0');
  assert.doesNotMatch(await popup.evaluate('document.body.innerText'), /another folder/);
});

test('a version that was installed in a terminal is used without a restart of Chrome', async () => {
  const popup = await openPopup(b.chrome);
  await popup.shows('Extension 9.0.0 · Bridge 9.0.0');
  replaceVersion('9.0.0', '9.2.0');
  for (const end = Date.now() + 15_000; await popup.isOpen();) {
    if (Date.now() > end) assert.fail(await popup.evaluate('document.body.innerText'));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await (await openPopup(b.chrome)).shows('Extension 9.2.0 · Bridge 9.2.0');
});

test('a script between two calls may end before the new version is used', async () => {
  const config = path.join(b.chrome.home, 'config.json');
  fs.writeFileSync(config, '{"callSeconds":5}');
  const mcp = await new McpClient(b.port).connect();
  const { text: opened } = await mcp.call('tabs', { action: 'open', url: b.site.origin });
  const tab = Number(/\[tab (\d+)\]/.exec(opened)[1]);
  const code = "await page.waitForTimeout(12000); return 'end'";
  const { text } = await mcp.call('run', { tab, code, timeoutMs: 30_000 });
  replaceVersion('9.2.0', '9.3.0');
  // Longer than it takes to notice the new version, and to look for scripts a second time.
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.match((await mcp.call('tabs')).text, /is being updated/);
  assert.equal(await mcp.run(undefined, { resume: /"resume": "(\w+)"/.exec(text)[1] }), 'end');
  const popup = await openPopup(b.chrome);
  for (const end = Date.now() + 15_000; await popup.isOpen();) {
    if (Date.now() > end) assert.fail(await popup.evaluate('document.body.innerText'));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await (await openPopup(b.chrome)).shows('Extension 9.3.0 · Bridge 9.3.0');
});
