import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { repoRoot } from '../lib/chrome.mjs';
import { useBrowser } from '../lib/setup.mjs';

// Chrome shows its debugging bar, and with it these conflicts, only in visible windows.
const options = { skip: !process.env.HEADED && 'needs HEADED=1' };
const fixture = (name) => path.join(repoRoot, 'e2e/fixtures', name);
const b = useBrowser(12420, {}, { extensions: [fixture('same-name')] });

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

test(
  'explains a copy that stays attached, and works on with simulated input',
  options,
  async () => {
    const [theirs, ours] = [await b.open('/form'), await b.open('/list')];
    await inExtension('/copy.js', attach(theirs));
    const { text } = await b.mcp.call('run', { tab: ours, code });
    assert.match(text, /another copy of this extension.* Using simulated input\.[\s\S]*=> 40$/);
    const started = Date.now();
    await b.mcp.call('run', { tab: ours, code });
    assert.ok(Date.now() - started < 3000, 'the wait must not repeat');
    await inExtension('/copy.js', detach(theirs));
  },
);
