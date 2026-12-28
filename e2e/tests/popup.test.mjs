import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { useBrowser } from '../lib/setup.mjs';

const b = useBrowser(12423);

/**
 * Open the popup's page in a tab, in English whatever the computer's language is.
 * @returns {Promise<{evaluate: (code: string) => Promise<any>, until: (code: string) => Promise<void>}>}
 *   `evaluate` runs an expression in the page like a click of the user would; `until` waits for one
 *   to become true.
 */
async function openPopup() {
  const { targetId } = await b.chrome.cdp('Target.createTarget', { url: 'about:blank' });
  const attached = await b.chrome.cdp('Target.attachToTarget', { targetId, flatten: true });
  const cdp = (method, params) => b.chrome.cdp(method, params, attached.sessionId);
  await cdp('Page.enable');
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: "if (globalThis.chrome?.i18n) chrome.i18n.getUILanguage = () => 'en-US'",
  });
  await cdp('Page.navigate', { url: `chrome-extension://${b.chrome.extensionId}/popup.html` });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await cdp('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description);
    return result.value;
  };
  const until = async (expression) => {
    for (const end = Date.now() + 8000; Date.now() < end;) {
      if (await evaluate(expression).catch(() => false)) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`${expression}\n${await evaluate('document.body.innerText')}`);
  };
  return { evaluate, until };
}
const status = (text) => `document.getElementById('status').textContent === '${text}'`;

test('the popup offers the settings of each client and copies them', async () => {
  const popup = await openPopup();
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
  const popup = await openPopup();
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
