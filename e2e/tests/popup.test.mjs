import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { openPopup } from '../lib/popup.mjs';
import { useBrowser } from '../lib/setup.mjs';

const b = useBrowser(12423);

const status = (text) => `document.getElementById('status').textContent === '${text}'`;

test('the popup offers the settings of each client and copies them', async () => {
  const popup = await openPopup(b.chrome);
  await popup.until(status('Ready'));
  const address = `http://127.0.0.1:${b.port}/mcp`;
  await popup.evaluate(
    'navigator.clipboard.writeText = async (text) => void (globalThis.copied = text)',
  );
  const copyFrom = async (selector) => {
    await popup.evaluate(`document.querySelector('${selector} .copy').click()`);
    return popup.evaluate('copied');
  };
  assert.equal(await copyFrom('main > .snippet'), address);
  assert.equal(
    await copyFrom('.window'),
    `claude mcp add --transport http mcp-chrome-pro ${address}`,
  );
  const lines = await popup.evaluate(
    "[...document.querySelectorAll('.window pre span')].map((word) => word.getClientRects().length)",
  );
  assert.deepEqual(new Set(lines), new Set([1]), 'a word is broken over two lines');
  await popup.evaluate("document.querySelectorAll('[role=tab]')[1].click()");
  assert.equal(await copyFrom('.window'), `codex mcp add mcp-chrome-pro --url ${address}`);
  assert.equal(await popup.evaluate("document.querySelector('.window .copy').title"), 'Copied');
  assert.equal(await popup.evaluate('document.images[0].naturalWidth'), 128);
});

test('an open popup notices a lost bridge and connects again on request', async () => {
  const popup = await openPopup(b.chrome);
  await popup.until(status('Ready'));
  const folder = path.join(b.chrome.profile, 'NativeMessagingHosts');
  const [manifest] = fs.readdirSync(folder);
  const away = path.join(b.chrome.profile, manifest);
  fs.renameSync(path.join(folder, manifest), away);
  process.kill(Number(fs.readFileSync(path.join(b.chrome.home, 'host.pid'), 'utf8')));
  await popup.until(status('Not connected yet'));
  assert.match(await popup.evaluate('document.body.innerText'), /npm install -g mcp-chrome-pro/);

  fs.renameSync(away, path.join(folder, manifest));
  await popup.evaluate("document.querySelector('.reconnect').click()");
  await popup.until(status('Ready'));
});
