import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { repoRoot } from '../lib/chrome.mjs';
import { useBrowser } from '../lib/setup.mjs';

// Chrome shows its debugging bar, and with it these conflicts, only in visible windows.
const options = { skip: !process.env.HEADED && 'needs HEADED=1' };
const fixture = (name) => path.join(repoRoot, 'e2e/fixtures', name);
const b = useBrowser(12417, {}, { extensions: [fixture('other-debugger')] });

/** Run code in the worker of one of the other extensions. */
async function inExtension(script, code) {
  const { targetInfos } = await b.chrome.cdp('Target.getTargets');
  const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.endsWith(script));
  const { sessionId } = await b.chrome.cdp('Target.attachToTarget', {
    targetId: worker.targetId,
    flatten: true,
  });
  const { result, exceptionDetails } = await b.chrome.cdp(
    'Runtime.evaluate',
    { expression: `(async () => { ${code} })()`, awaitPromise: true, returnByValue: true },
    sessionId,
  );
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description);
  return result.value;
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const attach = (tab) => `await chrome.debugger.attach({ tabId: ${tab} }, '1.3')`;
const detach = (tab) => `await chrome.debugger.detach({ tabId: ${tab} })`;
const code =
  "await page.reload(); await page.click('#next'); await page.getByText('page 2').waitFor(); return (await page.locator('td').allInnerTexts()).length";

test('another extension that debugs another tab does not disturb', options, async () => {
  const [theirs, ours] = [await b.open('/form'), await b.open('/list')];
  await inExtension('/worker.js', attach(theirs));
  const started = Date.now();
  const { text } = await b.mcp.call('run', { tab: ours, code });
  assert.match(text, /=> 40$/);
  assert.doesNotMatch(text, /Note/);
  assert.ok(Date.now() - started < 1500);
  await inExtension('/worker.js', detach(theirs));
});

test('the debugger is released some seconds after a run', options, async () => {
  await b.mcp.run('return 1', { tab: await b.open('/list') });
  await wait(10_600);
  const attached =
    "return (await chrome.debugger.getTargets()).filter((t) => t.attached && t.type === 'page').length";
  assert.equal(await inExtension('/worker.js', attached), 0);
});
