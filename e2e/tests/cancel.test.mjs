import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { repoRoot } from '../lib/chrome.mjs';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';
import { workerOf } from '../lib/worker.mjs';

/** Times at which the pages reported a step, by key. */
const hits = {};
const b = useBrowser(12431, {
  '/count': '<title>Count</title><button id=x>x</button>',
  '/hit': (url, _request, response) => {
    (hits[url.searchParams.get('k')] ??= []).push(Date.now());
    response.end('ok');
  },
  '/slow': (url, _request, response) =>
    setTimeout(() => response.end(`<title>Slow ${url.search}</title>`), 700),
  '/hangs': (_url, _request, response) => void setTimeout(() => response.end('late'), 8000),
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A script that reports a step every 50 ms for five seconds. */
const steps = (key) =>
  `state.kept = (state.kept ?? 0) + 1; for (let i = 0; i < 100; i++) { await page.evaluate(() => fetch('/hit?k=${key}').then(() => 0)); await page.waitForTimeout(50); }`;

/**
 * Check that a script stops soon after an action, and that the client can go on.
 * @param {string} key Key of the script's steps.
 * @param {() => unknown} stop Gives up the call.
 */
async function assertStops(key, stop) {
  while (!((hits[key]?.length ?? 0) >= 3)) await sleep(20);
  await stop();
  await sleep(400);
  const count = hits[key].length;
  await sleep(700);
  assert.equal(hits[key].length, count, 'the script went on after it was cancelled');
  assert.ok(count < 40, `${count} steps`);
}

const cancel = (client, requestId) =>
  client.post({ method: 'notifications/cancelled', params: { requestId, reason: 'test' } });

/** Open a tab for one client. */
const openFor = async (client, page = '/count') => {
  const url = b.site.origin + page;
  const { text } = await client.call('tabs', { action: 'open', url, newTab: true });
  return Number(/\[tab (\d+)\]/.exec(text)[1]);
};

test('a cancelled script stops at once and keeps the session usable', async () => {
  const client = await new McpClient(b.port).connect();
  const tab = await openFor(client);
  const call = client.post({
    id: 'a',
    method: 'tools/call',
    params: { name: 'run', arguments: { code: steps('a'), tab } },
  });
  await assertStops('a', () => cancel(client, 'a'));
  // The specification forbids an answer, but the connection must not stay open for ever.
  assert.equal(await call, undefined);
  assert.equal(await client.run('return state.kept', { tab }), 1, 'state survives');
});

test('a call that is cancelled while the sandbox starts does nothing', async () => {
  const inWorker = await workerOf(b.chrome);
  // Chrome may close the sandbox at any time. The next script opens it again.
  for (const way of ['cancel', 'close']) {
    const client = await new McpClient(b.port).connect();
    const tab = await openFor(client);
    await client.run('return 1', { tab });
    await inWorker('chrome.offscreen.closeDocument()');
    await sleep(100);
    const code = `await page.waitForTimeout(100); await page.evaluate(() => fetch('/hit?k=${way}').then(() => 0));`;
    const call = client
      .post({ id: way, method: 'tools/call', params: { name: 'run', arguments: { code, tab } } })
      .catch(() => undefined);
    await sleep(8);
    await (way === 'cancel' ? cancel(client, way) : client.close());
    await call;
    await sleep(400);
    assert.equal(hits[way], undefined, way);
  }
});

test('a script stops when its client is gone', async () => {
  const client = await new McpClient(b.port).connect();
  const tab = await openFor(client);
  const connection = new AbortController();
  const body = { name: 'run', arguments: { code: steps('b'), tab } };
  fetch(client.url, {
    method: 'POST',
    signal: connection.signal,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': client.session,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: body }),
  }).catch(() => undefined);
  await assertStops('b', () => connection.abort());
  assert.equal(await client.run('return state.kept', { tab }), 1);
});

test('the next script tells what became of one whose client gave it up', async () => {
  const client = await new McpClient(b.port).connect();
  const tab = await openFor(client);
  const code =
    "await page.click('#x'); await page.evaluate(() => void fetch('/hangs')); await page.waitForSelector('#never', { timeout: 9000 })";
  const args = { tab, code };
  const call = client.post({
    id: 8,
    method: 'tools/call',
    params: { name: 'run', arguments: args },
  });
  await sleep(1800);
  await cancel(client, 8);
  await call;
  const { text } = await client.call('run', { tab, code: 'return 1' });
  assert.match(
    text,
    /\nNote: an earlier call got no answer, because the client gave it up after 1\.\ds\. Its script was stopped during waitFor "#never.*", which had run for 1\.\ds.*\. The page still waited for the answer to:\n {2}GET http:\S+\/hangs \(1\.\ds\)\nDone before that, so do not simply repeat it: click "#x"\n=> 1$/,
  );
  const again = await client.call('run', { tab, code: 'return 2' });
  assert.doesNotMatch(again.text, /earlier call/, 'said once');
  // One that is waiting for its turn has done nothing, so there is nothing to tell.
  const other = await new McpClient(b.port).connect();
  const busy = other.run('await page.waitForTimeout(900)', { tab });
  await sleep(200);
  const queued = client.post({
    id: 9,
    method: 'tools/call',
    params: { name: 'run', arguments: { tab, code: 'return 3' } },
  });
  await sleep(200);
  await cancel(client, 9);
  await Promise.all([busy, queued]);
  assert.doesNotMatch((await client.call('run', { tab, code: 'return 4' })).text, /earlier call/);
});

test('nothing is left of a session that ends in the middle of a step', async () => {
  const count = async () => {
    const { targetInfos } = await b.chrome.cdp('Target.getTargets');
    return targetInfos.filter(({ type }) => type === 'worker').length;
  };
  const before = await count();
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      const client = await new McpClient(b.port).connect();
      const tab = await openFor(client);
      const step = 'await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 3000)))';
      const running = client.call('run', { tab, code: step }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await client.close();
      await running;
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(await count(), before);
});

test('a script that waits for its turn never starts, one that loops is terminated', async () => {
  const client = await new McpClient(b.port).connect();
  const tab = await openFor(client);
  const start = (id, code) =>
    client.post({
      id,
      method: 'tools/call',
      params: { name: 'run', arguments: { code, tab, timeoutMs: 20_000 } },
    });
  const loop = start('loop', "await page.evaluate(() => fetch('/hit?k=loop')); for (;;) {}");
  const waiting = start('waiting', "await page.evaluate(() => fetch('/hit?k=waiting'))");
  while (!hits.loop) await sleep(20);
  await cancel(client, 'waiting');
  await cancel(client, 'loop');
  await Promise.all([loop, waiting]);
  const started = Date.now();
  assert.equal(await client.run('return 1', { tab }), 1);
  assert.ok(Date.now() - started < 3000);
  assert.equal(hits.waiting, undefined);
});

test('a call that waits for a slow page does not hold up the next one', async () => {
  const client = await new McpClient(b.port).connect();
  const tab = await openFor(client);
  const slow = client.post({
    id: 'slow',
    method: 'tools/call',
    params: { name: 'run', arguments: { code: 'return 1', url: `${b.site.origin}/hangs` } },
  });
  await sleep(300);
  await cancel(client, 'slow');
  await slow;
  const started = Date.now();
  assert.equal(await client.run('return 2', { tab }), 2);
  assert.ok(Date.now() - started < 3000);
});

test('a page that loads after its call was cancelled does not become the current tab', async () => {
  const url = `${b.site.origin}/slow`;
  await Promise.all(
    Object.entries({
      run: { url: `${url}?run`, code: 'return 1' },
      snapshot: { url: `${url}?snapshot` },
      screenshot: { url: `${url}?screenshot` },
      tabs: { action: 'open', url: `${url}?tabs`, newTab: true },
    }).map(async ([name, args]) => {
      const client = await new McpClient(b.port).connect();
      const tab = await openFor(client);
      const call = client.post({
        id: name,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      await sleep(150);
      await cancel(client, name);
      await call;
      assert.equal(await client.run('return page.id', { tab }), tab);
      await sleep(1100);
      const { text } = await client.call('tabs', { action: 'list' });
      assert.match(text, new RegExp(`Slow \\?${name}`), 'the page has loaded meanwhile');
      assert.equal(await client.run('return page.id'), tab, name);
    }),
  );
  // Of two tabs that are opened together, the one that was asked for last is the current one.
  const client = await new McpClient(b.port).connect();
  const slow = client.call('tabs', { action: 'open', url: `${url}?last`, newTab: true });
  await sleep(50);
  const last = await openFor(client);
  await slow;
  assert.equal(await client.run('return page.id'), last);
});

test('a tab that a cancelled script was still waiting for does not become the current tab', async () => {
  await Promise.all(
    Object.entries({
      named: (busy) => ({ tab: busy, code: 'return 1' }),
      used: (busy, own) => ({ tab: own, code: `await tabs.use(${busy}); return 1` }),
    }).map(async ([name, args]) => {
      const [client, other] = await Promise.all([
        new McpClient(b.port).connect(),
        new McpClient(b.port).connect(),
      ]);
      const [busy, own] = [await openFor(other), await openFor(client)];
      const code = `await page.evaluate(() => fetch('/hit?k=busy-${name}').then(() => 0)); await page.waitForTimeout(700); return 1`;
      const holding = other.run(code, { tab: busy });
      while (!hits[`busy-${name}`]) await sleep(20);
      const call = client.post({
        id: name,
        method: 'tools/call',
        params: { name: 'run', arguments: args(busy, own) },
      });
      await sleep(150);
      await cancel(client, name);
      assert.equal(await call, undefined, 'it was cancelled before its turn');
      await holding;
      assert.equal(await client.run('return page.id'), own, name);
    }),
  );
});

test('the stdio command passes a cancellation on', async () => {
  const cli = path.join(repoRoot, 'packages/bridge/dist/cli.js');
  const child = spawn(process.execPath, [cli, 'stdio'], {
    env: { ...process.env, MCP_CHROME_PRO_HOME: b.chrome.home, MCP_CHROME_PRO_PORT: `${b.port}` },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const replies = new Map();
  let buffer = '';
  child.stdout.on('data', (data) => {
    buffer += data;
    for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) {
      const message = JSON.parse(buffer.slice(0, end));
      replies.set(message.id, message);
    }
  });
  const send = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const call = (id, args) =>
    send({ id, method: 'tools/call', params: { name: 'run', arguments: args } });
  const reply = async (id) => {
    while (!replies.has(id)) await sleep(10);
    return replies.get(id).result;
  };
  try {
    const clientInfo = { name: 'e2e', version: '0' };
    const params = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo };
    send({ id: 1, method: 'initialize', params });
    await reply(1);
    send({ method: 'notifications/initialized' });
    const tab = await openFor(b.mcp);
    call(2, { code: steps('stdio'), tab });
    await assertStops('stdio', () =>
      send({ method: 'notifications/cancelled', params: { requestId: 2 } }),
    );
    call(3, { code: 'return state.kept', tab });
    assert.match((await reply(3)).content[0].text, /=> 1$/, 'the session is still the same');
  } finally {
    child.kill();
  }
});
