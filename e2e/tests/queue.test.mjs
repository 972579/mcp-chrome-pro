/** Scripts that nobody waits for any more must not touch the page, neither now nor later. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';
import { workerOf } from '../lib/worker.mjs';

/** Times at which the pages reported a step, by key. */
const hits = {};
const pages = {
  '/count': '<title>Count</title><button id=x>x</button>',
  '/hit': (url, _request, response) => {
    (hits[url.searchParams.get('k')] ??= []).push(Date.now());
    response.end('ok');
  },
  '/late': (_url, _request, response) =>
    setTimeout(() => response.end('<title>Late</title><h1>Arrived</h1>'), 2500),
};
// Each test waits for long, so they have a browser each and run at the same time.
const queue = useBrowser(12441, pages);
const lost = useBrowser(12442, pages);
const late = useBrowser(12445, pages);

/** The result of some work, or undefined when it takes longer than `ms`. */
const within = (work, ms) => Promise.race([work, sleep(ms)]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hit = (key) => `await page.evaluate(() => fetch('/hit?k=${key}').then(() => 0));`;
/** Open a new tab for one client. */
const openFor = async (b, client) => {
  const url = `${b.site.origin}/count`;
  const { text } = await client.call('tabs', { action: 'open', url, newTab: true });
  return Number(/\[tab (\d+)\]/.exec(text)[1]);
};

test('scripts without an answer do not act', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('a script that waited too long for its session never starts', async () => {
      const client = await new McpClient(queue.port).connect();
      const [one, two] = [await openFor(queue, client), await openFor(queue, client)];
      const long = client.call('run', {
        tab: one,
        timeoutMs: 30_000,
        code: `${hit('long')} await page.waitForTimeout(23000); ${hit('long')} return 'done'`,
      });
      while (!hits.long) await sleep(20);
      const started = Date.now();
      const { text, isError } = await client.call('run', { tab: two, code: hit('late') });
      const waited = Date.now() - started;
      assert.equal(isError, true);
      assert.match(text, /earlier script of this connection is still running after 20s/);
      assert.match(text, /It ends within \d+s at the latest/);
      assert.ok(waited > 19_000 && waited < 21_500, `${waited} ms`);
      assert.match((await long).text, /=> done/);
      assert.equal(hits.long.length, 2);
      await sleep(500);
      assert.equal(hits.late, undefined, 'the script ran after its client was told that it failed');
      assert.equal(await client.run('return 1', { tab: two }), 1);
    }),

    t.test('a page that loads after its script has ended does not keep its tab', async () => {
      const { mcp, site, chrome } = late;
      const code = `await tabs.open('${site.origin}/late', { newTab: true })`;
      const { text } = await mcp.call('run', {
        tab: await openFor(late, mcp),
        timeoutMs: 1000,
        code,
      });
      assert.match(text, /reached its time limit of 1000ms during tabs\.open/);
      let tab;
      while (!tab) {
        const { text: list } = await mcp.call('tabs', { action: 'list' });
        tab = Number(/(\d+) {2}Late/.exec(list)?.[1]);
        await sleep(50);
      }
      // Whoever held the tab for the script that is over must have had the time to do so.
      await sleep(500);
      const inWorker = await workerOf(chrome);
      const connections = () =>
        inWorker(
          'chrome.debugger.getTargets().then((all) => all.filter((t) => t.attached && t.tabId).length)',
        );
      const free = async () => {
        while ((await connections()) > 0) await sleep(200);
        return true;
      };
      assert.equal(await within(free(), 13_000), true, 'the debugger stayed connected');
      const started = Date.now();
      assert.equal(await mcp.run("return page.textContent('h1')", { tab }), 'Arrived');
      assert.ok(Date.now() - started < 5000, 'the tab was not free');
    }),

    t.test('scripts stop and tabs are free when the bridge is gone', async () => {
      const client = await new McpClient(lost.port).connect();
      const tab = await openFor(lost, client);
      const loop = `for (let i = 0; i < 400; i++) { ${hit('lost')} await page.waitForTimeout(50); }`;
      const call = client.call('run', { tab, code: loop });
      call.catch(() => undefined);
      while (!((hits.lost?.length ?? 0) >= 3)) await sleep(20);
      process.kill(Number(fs.readFileSync(path.join(lost.chrome.home, 'host.pid'), 'utf8')));
      await assert.rejects(call);
      await sleep(1000);
      const count = hits.lost.length;
      await sleep(700);
      assert.equal(hits.lost.length, count, 'the script went on without a client');
      // Chrome starts the bridge again. Its first client gets the tab, which nobody uses now.
      let next;
      while (!next) next = await new McpClient(lost.port).connect().catch(() => sleep(50));
      const url = `${lost.site.origin}/count`;
      const { text } = await next.call('tabs', { action: 'open', url });
      assert.match(text, new RegExp(`\\[tab ${tab}\\].*\\(reused\\)`));
      assert.equal(await next.run('return 1', { tab }), 1);
    }),
  ]);
});
