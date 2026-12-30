/** Scripts that take longer than one call: it ends in time for every client, and they go on. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';
import { workerOf } from '../lib/worker.mjs';

/** Requests by key, with the time of each. */
const hits = {};
const b = useBrowser(
  12447,
  {
    '/query': `<title>Query</title><button id=go onclick="fetch('/api/run' + location.search, { method: 'POST' })">Go</button>`,
    '/api/run': (url, request, response) => {
      // The page's own polling is answered at once, a query takes long.
      if (request.method === 'GET') return void response.end('{"rows":0}');
      (hits[`run-${url.searchParams.get('k')}`] ??= []).push(Date.now());
      // Chrome has six connections to a site for all tabs, so only those take long that need to.
      const isSlow = ['long', 'poll'].includes(url.searchParams.get('k'));
      const ms = Number(url.searchParams.get('ms') ?? (isSlow ? 22_000 : 0));
      setTimeout(() => response.end('{"rows":7}'), ms).unref();
    },
    // An answer that takes long, at the end of a redirect.
    '/api/save': (_url, _request, response) =>
      response.writeHead(303, { location: '/api/review' }).end(),
    '/api/review': (_url, _request, response) =>
      void setTimeout(() => response.end('saved'), 22_000).unref(),
    '/loads': (_url, _request, response) =>
      void setTimeout(() => response.end('<title>Loaded</title>'), 16_000).unref(),
    '/hit': (url, _request, response) => {
      (hits[url.searchParams.get('k')] ??= []).push(Date.now());
      response.end('ok');
    },
  },
  { config: { callSeconds: 5 } },
);
const CALL_MS = 5000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Open a page in a session of its own; `key` names its requests. `call` runs a script there and measures the time. */
async function start(key) {
  const client = await new McpClient(b.port).connect();
  const url = `${b.site.origin}/query?k=${key}`;
  const { text } = await client.call('tabs', { action: 'open', url, newTab: true });
  const tab = Number(/\[tab (\d+)\]/.exec(text)[1]);
  const timed = async (args) => {
    const started = Date.now();
    const result = await client.call('run', args);
    return { ...result, ms: Date.now() - started };
  };
  return { client, tab, call: (code, more) => timed({ tab, code, ...more }), timed };
}
const idIn = (text) => /\{"resume": "(\w+)"\}/.exec(text)?.[1];
/** Reports a step ten times a second, for a minute. */
const steps = (key) =>
  `await page.click('#go'); for (let i = 0; i < 600; i++) { await page.evaluate(() => fetch('/hit?k=${key}').then(() => 0)); console.log('step ' + i); await page.waitForTimeout(100); }`;

test('scripts that take longer than one call', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('every call ends in time, and the last one has the result', async () => {
      const { call, timed } = await start('long');
      const code =
        "const r = await page.waitForResponse('/api/run', () => page.click('#go')); return r.json()";
      let answer = await call(code, { timeoutMs: 60_000 });
      const id = idIn(answer.text);
      assert.ok(id, answer.text);
      assert.match(
        answer.text,
        /^\[tab \d+\] Query http\S+\nStill running after 5s, as script r\d+\. It has 55s left\. It was in waitForResponse, which had run for [45]\.\ds.*\nThe page still waits for the answer to:\n {2}POST http:\S+\/api\/run\?k=long \([45]\.\ds\)\nDone so far: click "#go"\n/,
      );
      let calls = 1;
      for (; idIn(answer.text); calls += 1) {
        assert.ok(answer.ms < CALL_MS + 700, `${answer.ms} ms`);
        assert.equal(answer.isError, false);
        assert.doesNotMatch(answer.text, /=> /, 'there is no value yet');
        answer = await timed({ resume: id });
      }
      // This is longer than a wait takes when nothing is under way.
      assert.equal(calls, 5);
      assert.match(answer.text, /\n=> \{"rows":7\}$/);
      assert.equal((await timed({ resume: id })).text, answer.text);
      assert.equal(hits['run-long'].length, 1, 'nobody sent it again');
    }),

    t.test('a wait without any request ends as soon as ever', async () => {
      const { call, timed } = await start();
      let answer = await call("await page.waitForResponse('/nothing')", { timeoutMs: 60_000 });
      let ms = answer.ms;
      for (let id; (id = idIn(answer.text)); ms += answer.ms) answer = await timed({ resume: id });
      assert.match(answer.text, /within 20000ms\. The page sent no data requests/);
      assert.ok(ms > 19_000 && ms < 22_500, `${ms} ms`);
    }),

    t.test('after 20 seconds only requests count that were sent before', async () => {
      const { call, timed } = await start('poll');
      const code = `const r = await page.waitForResponse('/api/run', () => page.evaluate(() => {
        void fetch('/api/run?k=poll', { method: 'POST' }); setTimeout(() => fetch('/api/run?k=poll'), 20_600); }));
        return [r.method(), r.json().rows]`;
      let answer = await call(code, { timeoutMs: 60_000 });
      for (let id; (id = idIn(answer.text));) answer = await timed({ resume: id });
      assert.match(answer.text, /=> \["POST",7\]$/);
    }),

    t.test('a redirect is no answer while what it leads to is under way', async () => {
      const read = async (key, match) => {
        const { call, timed } = await start(key);
        const code = `const r = await page.waitForResponse(${match}, () => page.evaluate(() => void fetch('/api/save', { method: 'POST' })));
          return [r.method(), r.status(), r.text()]`;
        let answer = await call(code, { timeoutMs: 60_000 });
        for (let id; (id = idIn(answer.text));) answer = await timed({ resume: id });
        return answer.text.split('\n').at(-1);
      };
      const answers = await Promise.all([
        read('text', "'/api/'"),
        read('predicate', "(r) => r.url().includes('/api/')"),
      ]);
      assert.deepEqual(answers, Array(2).fill('=> ["GET",200,"saved"]'));
    }),

    t.test('other tools have the time they need', async () => {
      const client = await new McpClient(b.port).connect();
      const url = `${b.site.origin}/loads`;
      const { text, isError } = await client.call('tabs', { action: 'open', url, newTab: true });
      assert.equal(isError, false, text);
      assert.match(text, /\] Loaded http/);
    }),

    t.test('an answer that is still being read has come in time', async () => {
      const { tab, call, timed } = await start('read');
      const inWorker = await workerOf(b.chrome);
      await inWorker(`(() => { const { sendCommand } = chrome.debugger; chrome.debugger.sendCommand = async (...args) => {
        const result = await Reflect.apply(sendCommand, chrome.debugger, args);
        if (args[0].tabId === ${tab} && args[1] === 'Network.getResponseBody') await new Promise((resolve) => setTimeout(resolve, 1600));
        return result; }; })()`);
      const code =
        "const r = await page.waitForResponse('/api/run', () => page.evaluate(() => void fetch('/api/run?ms=19100', { method: 'POST' }))); return r.json()";
      let answer = await call(code, { timeoutMs: 60_000 });
      for (let id; (id = idIn(answer.text));) answer = await timed({ resume: id });
      assert.match(answer.text, /=> \{"rows":7\}$/);
    }),

    t.test('stop says so, wherever the script is and whatever it does about it', async () => {
      const { tab, call, timed } = await start('caught');
      const other = await new McpClient(b.port).connect();
      const holding = call('await page.waitForTimeout(30000).catch(() => 0); return 42', {
        timeoutMs: 60_000,
      });
      await sleep(200);
      const queued = await other.call('run', { tab, code: 'return 1' });
      const early = await other.call('run', { stop: idIn(queued.text) });
      assert.equal(early.isError, false, early.text);
      assert.match(early.text, /stopped, as asked, before any of its code ran/);
      const late = await timed({ stop: idIn((await holding).text) });
      assert.equal(late.isError, false);
      assert.match(late.text, /Note: The script was stopped, as asked\.[^]*=> 42$/);
      const failing = await call(
        "await page.waitForTimeout(30000).catch(() => { throw new Error('mine') })",
        { timeoutMs: 60_000 },
      );
      const failed = await timed({ stop: idIn(failing.text) });
      assert.equal(failed.isError, false);
      assert.match(failed.text, /Note: The script was stopped, as asked\..*: mine/);
    }),

    t.test('stop ends the script at once and says what it has done', async () => {
      const { client, tab, call, timed } = await start();
      const running = await call(steps('stop'), { timeoutMs: 60_000 });
      assert.match(running.text, /\nConsole output, the end of it:\n(?: {2}.*\n)+ {2}step \d+$/);
      const { text, isError } = await timed({ stop: idIn(running.text) });
      assert.equal(isError, false, text);
      assert.match(text, /\nNote: The script was stopped, as asked\./);
      assert.match(text, /Done before that, so do not simply repeat it: click "#go"/);
      const count = hits.stop.length;
      assert.ok(count > 5, `${count} steps`);
      await sleep(500);
      assert.equal(hits.stop.length, count);
      const started = Date.now();
      assert.equal(await client.run('return 1', { tab }), 1);
      assert.ok(Date.now() - started < 1000);
    }),

    t.test('a client that gives up while it waits stops the script', async () => {
      const { client, tab, call } = await start();
      const { text } = await call(steps('gone'), { timeoutMs: 60_000 });
      const params = { name: 'run', arguments: { resume: idIn(text) } };
      const waiting = client.post({ id: 'w', method: 'tools/call', params });
      await sleep(400);
      await client.post({ method: 'notifications/cancelled', params: { requestId: 'w' } });
      await waiting;
      await sleep(400);
      const count = hits.gone.length;
      await sleep(500);
      assert.equal(hits.gone.length, count);
      const next = await client.call('run', { tab, code: 'return 2' });
      assert.match(next.text, /Note: an earlier call got no answer, because the client gave it up/);
    }),

    t.test('a script that still waits for its tab can be waited for, too', async () => {
      const { tab, call } = await start();
      const other = await new McpClient(b.port).connect();
      const long = call('await page.waitForTimeout(8000); return 1', { timeoutMs: 60_000 });
      await sleep(300);
      const { text } = await other.call('run', { tab, code: 'return 3' });
      assert.match(text, /has not started yet/);
      const late = await other.call('run', { resume: idIn(text) });
      assert.match(late.text, /=> 3$/);
      // The other script has ended between two calls, which its client hears of with the next one.
      const id = idIn((await long).text);
      assert.match((await call('return 4')).text, new RegExp(`"resume": "${id}"[^]*=> 4$`));
      // Nobody else can get at it.
      const foreign = await other.call('run', { resume: id });
      assert.ok(foreign.isError);
      assert.match(foreign.text, new RegExp(`no script "${id}"`));
    }),

    t.test('a second script of the client is told how to deal with the first', async () => {
      const { client, tab, call } = await start('busy');
      // Looking at the tab takes long here, so the second script gets its id before the first.
      const inWorker = await workerOf(b.chrome);
      await inWorker(`(() => { const { get } = chrome.tabs; chrome.tabs.get = async (id) => {
        const found = await get.call(chrome.tabs, id);
        if (id === ${tab}) await new Promise((resolve) => setTimeout(resolve, 400));
        return found; }; })()`);
      const first = call(steps('busy'), { timeoutMs: 60_000 });
      await sleep(100);
      const second = await call('return 5');
      const id = idIn((await first).text);
      assert.notEqual(id, idIn(second.text));
      const last = await client.call('run', { resume: idIn(second.text) });
      const end = await client.call('run', { resume: idIn(last.text) });
      const busy = await client.call('run', { resume: idIn(end.text) });
      assert.match(busy.text, /earlier script of this connection is still running after 20s/);
      assert.match(busy.text, new RegExp(`\\{"stop": "${id}"\\}`));
      await client.call('run', { stop: id });
      assert.equal(await client.run('return 6', { tab }), 6);
    }),
  ]);
});

test('a call says what is missing or too much', async () => {
  const { client } = await start();
  for (const args of [{}, { code: ' ' }, { code: 'return 1', resume: 'r1' }, { resume: 5 }])
    assert.equal((await client.call('run', args)).isError, true, JSON.stringify(args));
});
