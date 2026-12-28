import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { fakeNpm } from '../lib/npm.mjs';
import { openPopup } from '../lib/popup.mjs';
import { useBrowser } from '../lib/setup.mjs';

const npm = fakeNpm();
npm.publish({ latest: '9.0.0' });
const b = useBrowser(12437, undefined, { packageRoot: npm.packageRoot });
after(() => npm.remove());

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
  // What `npm install -g` and `mcp-chrome-pro install` leave behind, except for the registration.
  const replace = (file) =>
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('"9.0.0"', '"9.2.0"'));
  const chunks = path.join(npm.packageRoot, 'dist/chunks');
  for (const name of fs.readdirSync(chunks)) replace(path.join(chunks, name));
  replace(path.join(npm.packageRoot, 'dist/extension/manifest.json'));
  replace(path.join(b.chrome.home, 'extension/manifest.json'));
  for (const end = Date.now() + 15_000; await popup.isOpen();) {
    if (Date.now() > end) assert.fail(await popup.evaluate('document.body.innerText'));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await (await openPopup(b.chrome)).shows('Extension 9.2.0 · Bridge 9.2.0');
});
