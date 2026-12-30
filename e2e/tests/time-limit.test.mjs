/** What a client is told when a script runs out of time: the step that used it up. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';

const b = useBrowser(12440, {
  '/plain': '<title>Plain</title><input id=text>',
  // Headers without a body: Chrome runs no scripts in such a document, so every step hangs. The
  // request ends after a while, because it keeps one of the six connections to a site.
  '/half': (_url, _request, response) => {
    response.flushHeaders();
    setTimeout(() => response.end(), 6000);
  },
  '/query':
    '<title>Query</title><button id=go onclick="fetch(\'/slow?token=s3cret\').then((r) => r.text()).then((t) => (s.textContent = t))">Go</button><p id=s>Loading</p>',
  '/slow': (_url, _request, response) => void setTimeout(() => response.end('7 rows'), 4000),
});

/**
 * Run a script in a session and a tab of its own until its time is up.
 * @param {string} code Script.
 * @param {number} [timeoutMs] Time limit.
 * @returns {Promise<string>} Last line of the result, which is the error.
 */
async function timeOut(code, timeoutMs = 2000) {
  const client = await new McpClient(b.port).connect();
  const url = `${b.site.origin}/plain`;
  const { text: opened } = await client.call('tabs', { action: 'open', url, newTab: true });
  const tab = Number(/\[tab (\d+)\]/.exec(opened)[1]);
  const { text, isError } = await client.call('run', { tab, code, timeoutMs });
  assert.ok(isError);
  return text.split('\n').at(-1);
}
/** Script that leaves its tab with a document that does not answer, and then does one step. */
const stuckAt = (step) =>
  `await page.evaluate(() => void setTimeout(() => (location.href = '/half'))); await page.waitForTimeout(500); ${step}`;
/** The same with a page that is busy for some seconds. The first step makes the tab ready before. */
const busyAt = (step) =>
  `await page.focus('#text'); await page.evaluate(() => void setTimeout(() => { const end = Date.now() + 4000; while (Date.now() < end); })); await page.waitForTimeout(100); ${step}`;

test('the error names the unfinished step and its time, but not what was entered', async () => {
  const [fill, insert, script] = await Promise.all([
    timeOut(stuckAt("await page.fill('#text', 's3cret')")),
    timeOut(busyAt("await page.keyboard.insertText('s3cret')")),
    timeOut("await page.evaluate(() => new Promise(() => 's3cret'))"),
  ]);
  assert.match(
    fill,
    /^Error: The script reached its time limit of 2000ms during fill "#text", which had run for 1\.\ds and was waiting for the page to answer \(1\.\ds\) \(script line 1\)$/,
  );
  assert.match(insert, /limit of 2000ms during keyboard\.insertText, which had run for 1\.\ds/);
  assert.match(script, /during evaluate, .* waiting for the script in the page to end \(\d\.\ds\)/);
  for (const text of [fill, insert, script]) assert.ok(!text.includes('s3cret'), text);
});

test('a script that is stuck in its own code is not blamed on a step', async () => {
  const text = await timeOut("await page.textContent('title'); for (;;) {}", 1000);
  assert.match(text, /within its time limit of 1000ms and was terminated; `state` was reset\.$/);
});

test('scripts that run at the same time name their own step', async () => {
  const names = ['one', 'two', 'three'];
  const texts = await Promise.all(
    names.map((name) => timeOut(stuckAt(`await page.locator('#${name}').count()`))),
  );
  names.forEach((name, i) => {
    assert.match(texts[i], new RegExp(`during count "#${name}", which had run for`));
    for (const other of names.filter((n) => n !== name)) assert.ok(!texts[i].includes(`#${other}`));
  });
});

test('a script that fails says what the page still waits for', async () => {
  const run = async (code, timeoutMs) => {
    const client = await new McpClient(b.port).connect();
    const url = `${b.site.origin}/query`;
    const { text: opened } = await client.call('tabs', { action: 'open', url, newTab: true });
    const tab = Number(/\[tab (\d+)\]/.exec(opened)[1]);
    return (await client.call('run', { tab, code, timeoutMs })).text;
  };
  const go = "await page.click('#go');";
  const [limit, step, quick, fine] = await Promise.all([
    // The time of the whole script is up, or that of one step.
    run(`${go} await page.waitForFunction(() => s.textContent !== 'Loading')`, 2000),
    run(`${go} await page.locator('text=rows').waitFor({ timeout: 1500 })`),
    // Whoever fails at once learns nothing from a request that has just been sent.
    run(`${go} throw new Error('mine')`),
    run(`${go} await page.waitForTimeout(1300); return 1`),
  ]);
  const waiting =
    /\nNote: only the script has ended\. The page still waits for the answer to:\n {2}GET http:\S+\/slow\?token=\S+ \([12]\.\ds\)\n/;
  for (const text of [limit, step]) {
    assert.match(text, waiting);
    assert.ok(!text.includes('s3cret'), text);
  }
  assert.match(limit, /\nError: The script reached its time limit of 2000ms/);
  for (const text of [quick, fine]) assert.doesNotMatch(text, /still waits/);
});
