import assert from 'node:assert/strict';
import { test } from 'node:test';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';

const b = useBrowser(12411, {
  '/focus':
    '<title>Focus</title><input id=i><script>window.seen=[];i.focus();for(const e of ["focus","blur"]){addEventListener(e,()=>seen.push("win-"+e));i.addEventListener(e,()=>seen.push("input-"+e))}document.addEventListener("visibilitychange",()=>seen.push(document.visibilityState))</script>',
  '/item': (url, _request, response) =>
    setTimeout(() => response.end(`<title>Item</title><h1>${url.searchParams.get('v')}</h1>`), 60),
  '/slow-item': (_url, _request, response) =>
    setTimeout(() => response.end('<title>Slow item</title>'), 450),
  '/timers':
    '<title>Timers</title><script>window.n=0;(function f(){n++;setTimeout(f,10)})()</script>',
});

/** Ask Chrome itself which tabs exist. */
const chromeTabs = async () => await b.mcp.run('return await tabs.list()');

test('an open page is reused, a missing one is opened in the background', async () => {
  const [{ id: activeBefore }] = (await chromeTabs()).filter((t) => t.active);
  const first = await b.open('/form');
  assert.equal(await b.open('/form'), first);
  const { text } = await b.mcp.call('run', {
    url: `${b.site.origin}/form`,
    code: 'return page.id',
  });
  assert.match(text, new RegExp(`=> ${first}$`));
  const tabs = await chromeTabs();
  assert.equal(tabs.filter((t) => t.url.endsWith('/form')).length, 1);
  assert.equal(tabs.find((t) => t.active).id, activeBefore, 'focus must not move');
});

test('one script works in several tabs at the same time without mixing them up', async () => {
  const code = `const urls = Array.from({ length: 6 }, (_, i) => '${b.site.origin}/form?p=' + i);
    return await Promise.all(urls.map(async (url, i) => {
      const tab = await tabs.open(url, { newTab: true });
      try {
        for (let n = 0; n < 8; n++) {
          if (n % 2) await tab.fill('#i' + n, 'tab' + i);
          else { await tab.click('#i' + n); await tab.keyboard.type('tab' + i); }
        }
        await tab.click('#go');
        return await tab.locator('#ok').innerText();
      } finally { await tab.close(); }
    }))`;
  const tab = await b.open('/form');
  assert.deepEqual(
    await b.mcp.run(code, { tab }),
    Array.from({ length: 6 }, (_, i) => `${Array(8).fill(`tab${i}`).join('|')}|a|false`),
  );
});

test('the help shows how to read all pages of a list', async () => {
  const text = await b.mcp.run("return page.help('patterns')", { tab: await b.open('/list') });
  const code = /^All pages of a list: (.*)$/m.exec(text)[1];
  const rows = await b.mcp.run(code, { tab: await b.open('/list') });
  assert.equal(rows.length, 200);
  assert.match(rows.at(-1), /^row 199/);
});

test('the result names the tabs that the page has opened and the script does not know', async () => {
  const tab = await b.open('/link?opens');
  const run = async (code) => (await b.mcp.call('run', { tab, code })).text;
  const opened = /^Note: a new tab was opened from the page: \[tab (\d+)\] (\S+)\. .*$/gm;
  const link = await run("await page.click('#blank'); return page.url()");
  const [[, id, url]] = [...link.matchAll(opened)];
  assert.equal(url, `${b.site.origin}/form`);
  assert.match(link, /\?opens$/, 'the script stays on its page');
  assert.equal(await b.mcp.run('return page.title()', { tab: Number(id) }), 'Form');
  // Also when the script has failed, and without what may be a credential.
  const failed = await run(
    "await page.evaluate(() => void window.open('/form?token=s3cret&n=1')); throw new Error('no')",
  );
  assert.match([...failed.matchAll(opened)][0][2], /\/form\?token=\[hidden\]&n=1$/);
  assert.match(failed, /\nError: no/);
  for (const known of [
    "const p = await page.waitForPopup(() => page.click('#blank')); return p.title()",
    "const p = await page.waitForPopup(() => page.click('#blank')); await p.close(); return 1",
    `await tabs.open('${b.site.origin}/list?mine', {newTab: true}); return 1`,
  ])
    assert.doesNotMatch(await run(known), /new tab was opened/, known);
});

test('tabs that were closed again do not keep the result from naming one that is open', async () => {
  const tab = await b.open('/link?many');
  const code = `for (let i = 0; i < 6; i++) await page.evaluate(() => window.open('/form?gone').close());
    await page.evaluate(() => void window.open('/form?stays'));`;
  const { text } = await b.mcp.call('run', { tab, code });
  assert.match(text, /new tab was opened from the page: \[tab \d+\] \S+\/form\?stays\. /);
  assert.doesNotMatch(text, /\?gone/);
});

test('a script that has to look for its tab again does not undo a later choice', async () => {
  const [client, other] = await Promise.all([1, 2].map(() => new McpClient(b.port).connect()));
  const url = `${b.site.origin}/form?both`;
  const both = await client.run(`return (await tabs.open('${url}', {newTab: true})).id`);
  const chosen = await client.run(
    `return (await tabs.open('${b.site.origin}/list?chosen', {newTab: true})).id`,
  );
  const holding = other.run(
    `await page.waitForTimeout(900); await page.goto('${b.site.origin}/link?gone')`,
    { tab: both },
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  const waiting = client.run('return [page.id, page.url()]', { url });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await client.call('snapshot', { tab: chosen });
  await holding;
  const [found, address] = await waiting;
  assert.notEqual(found, both, 'the script had to look again');
  assert.equal(address, url);
  assert.equal(await client.run('return page.id'), chosen);
});

test('tabs are not put into a group', async () => {
  const id = await b.open('/form');
  await b.mcp.run("await page.fill('#i0', 'x')", { tab: id });
  const { targetInfos } = await b.chrome.cdp('Target.getTargets');
  const worker = targetInfos.find(
    (t) => t.type === 'service_worker' && t.url.includes(b.chrome.extensionId),
  );
  const { sessionId } = await b.chrome.cdp('Target.attachToTarget', {
    targetId: worker.targetId,
    flatten: true,
  });
  const { result } = await b.chrome.cdp(
    'Runtime.evaluate',
    {
      expression: 'chrome.tabs.query({}).then(t=>t.map(x=>x.groupId))',
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
  );
  assert.ok(
    result.value.every((group) => group === -1),
    JSON.stringify(result.value),
  );
});

test('the same page with another query is navigated instead of duplicated', async () => {
  const id = await b.open('/list?a=1');
  assert.equal(await b.open('/list?a=2'), id);
});

test('addresses that are opened together get a tab each, one after another share one', async () => {
  const items = async () =>
    (await chromeTabs()).filter(({ url }) => url.includes('/item')).map(({ id }) => id);
  const tab = await b.open('/form');
  const first = await b.open('/item?v=0');
  const read = `const url = '${b.site.origin}/item?v=';
    const read = async (v) => { const item = await tabs.open(url + v); await item.waitForTimeout(80); return [await item.textContent('h1'), item.id]; };`;
  const run = (code) => b.mcp.run(`${read} ${code}`, { tab });
  const close = (ids) =>
    Promise.all(ids.map((id) => b.mcp.call('tabs', { action: 'close', tab: id })));

  const alone = await run('return [await read(1), await read(2), await read(3)]');
  assert.deepEqual(alone, [
    ['1', first],
    ['2', first],
    ['3', first],
  ]);

  // The first one is open already, two are the same, and one may use the tab that is there.
  const together = await run('return Promise.all([3, 4, 5, 5, 6].map(read))');
  assert.deepEqual(
    together.map(([text]) => text),
    ['3', '4', '5', '5', '6'],
  );
  assert.equal(together[0][1], first);
  assert.equal(together[2][1], together[3][1]);
  assert.equal((await items()).length, 4);
  await close((await items()).filter((id) => id !== first));

  // Two at a time: a tab is used again when nobody has worked in it for a moment.
  const queue = `const left = Array.from({ length: 12 }, (_, i) => 10 + i), seen = [];
    await Promise.all([1, 2].map(async () => { while (left.length) { const v = left.shift(); seen.push([v, Number((await read(v))[0])]); } })); return seen`;
  for (const [wanted, got] of await run(queue)) assert.equal(got, wanted);
  assert.ok((await items()).length <= 5, `${(await items()).length} tabs`);
  await close((await items()).filter((id) => id !== first));

  // Calls of a tool that arrive together.
  const calls = await Promise.all(
    [31, 32, 33].map((v) =>
      b.mcp.call('tabs', { action: 'open', url: `${b.site.origin}/item?v=${v}` }),
    ),
  );
  const ids = calls.map(({ text }) => Number(/\[tab (\d+)\]/.exec(text)[1]));
  assert.equal(new Set(ids).size, 3);
  for (const [i, { text }] of calls.entries()) {
    assert.match(text, new RegExp(`v=${31 + i} `));
    assert.doesNotMatch(text, /another client/);
  }
});

test('every call has its own time limit for a page that several wait for', async () => {
  const tab = await b.open('/form');
  for (const [i, limits] of [
    [60, 2000],
    [2000, 60],
  ].entries()) {
    const code = `const open = async (timeout) => {
        try { return (await tabs.open('${b.site.origin}/slow-item?${i}', { timeout })).id; } catch (error) { return error.message; }
      };
      return Promise.all([${limits}].map(open))`;
    const results = await b.mcp.run(code, { tab });
    const [short, long] = i ? results.reverse() : results;
    assert.match(String(short), /did not reach "domcontentloaded" within 60ms/);
    assert.equal(typeof long, 'number', String(long));
    assert.equal(await b.mcp.run('return page.title()', { tab: long }), 'Slow item');
  }
  const slow = (await chromeTabs()).filter(({ url }) => url.includes('/slow-item'));
  assert.equal(slow.length, 1, 'both wait for the same tab');
});

test('fragment routes get their own tab, plain anchors share one', async () => {
  const route = await b.open('/big#/a');
  assert.notEqual(await b.open('/big#/b'), route);
  assert.equal(await b.open('/big#/a'), route);
  const id = await b.open('/form#a');
  assert.equal(await b.open('/form#b'), id);
  const code = `await page.goto('${b.site.origin}/form#/b'); await page.goto('${b.site.origin}/form#/c'); return page.url()`;
  assert.match(await b.mcp.run(code, { tab: id }), /#\/c$/);
});

test('newTab always opens another tab', async () => {
  const id = await b.open('/form');
  const { text } = await b.mcp.call('tabs', {
    action: 'open',
    url: `${b.site.origin}/form`,
    newTab: true,
  });
  const other = Number(/\[tab (\d+)\]/.exec(text)[1]);
  assert.notEqual(other, id);
  await b.mcp.call('tabs', { action: 'close', tab: other });
});

test('a script stays on its tab when the user switches tabs', async () => {
  const id = await b.open('/form');
  const other = await b.open('/big');
  const run = b.mcp.run(
    "await page.waitForTimeout(300); await page.fill('#i3', 'locked'); return [page.id, await page.inputValue('#i3')]",
    { tab: id },
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  const user = await new McpClient(b.port).connect();
  await user.call('tabs', { action: 'activate', tab: other });
  assert.deepEqual(await run, [id, 'locked']);
});

test('a closed tab is an error and never replaced by another tab', async () => {
  const session = await new McpClient(b.port).connect();
  const opened = await session.call('tabs', { action: 'open', url: `${b.site.origin}/link` });
  const id = Number(/\[tab (\d+)\]/.exec(opened.text)[1]);
  await b.mcp.call('tabs', { action: 'close', tab: id });
  for (const args of [{ tab: id }, {}]) {
    const { text, isError } = await session.call('run', { code: 'return 1', ...args });
    assert.ok(isError);
    assert.match(text, /is closed/);
  }
});

test('tab: "active" and text matches', async () => {
  const id = await b.open('/big');
  await b.mcp.call('tabs', { action: 'activate', tab: id });
  assert.equal(await b.mcp.run('return page.id', { tab: 'active' }), id);
  assert.equal(await b.mcp.run('return page.id', { tab: 'Big' }), id);
  const missing = await b.mcp.call('run', { tab: 'no such page', code: 'return 1' });
  assert.match(missing.text, /No open tab matches/);
});

test('reading a background tab leaves it alone, acting on it does not', async () => {
  const id = await b.open('/focus');
  await b.mcp.call('snapshot', { tab: id });
  await b.mcp.call('screenshot', { tab: id });
  const read =
    "await page.console(); await page.snapshot(); await page.locator('#i').inputValue(); return await page.evaluate(() => window.seen.join(' '))";
  assert.equal(await b.mcp.run(read, { tab: id }), '');
  const act = "await page.fill('#i', 'x'); return await page.evaluate(() => window.seen.join(' '))";
  assert.match(await b.mcp.run(act, { tab: id }), /win-focus/);
});

test('page timers run at full speed in a background tab while a script runs', async () => {
  const id = await b.open('/timers');
  const ticks = await b.mcp.run(
    'const a = await page.evaluate("n"); await page.waitForTimeout(500); return await page.evaluate("n") - a',
    { tab: id },
  );
  assert.ok(ticks > 5, `only ${ticks} ticks in 500ms`);
});

test('goto, reload, history and waiting for the address', async () => {
  const id = await b.open('/link');
  const code = `await page.click('#slow'); const arrived = await page.textContent('#done');
    await page.goBack(); const back = page.url(); await page.goForward(); await page.reload();
    await page.waitForURL('**/slow'); return [arrived, new URL(back).pathname, new URL(page.url()).pathname]`;
  assert.deepEqual(await b.mcp.run(code, { tab: id }), ['Arrived', '/link', '/slow']);
});

test('a failed navigation is reported', async () => {
  const { text, isError } = await b.mcp.call('run', {
    code: "await page.goto('http://127.0.0.1:9/')",
    tab: await b.open('/form'),
  });
  assert.ok(isError);
  assert.match(text, /ERR_/);
  await b.mcp.call('run', { code: `await page.goto('${b.site.origin}/form')` });
});

test('an endless loop is terminated and the session keeps working', async () => {
  const id = await b.open('/form');
  const started = Date.now();
  const { text, isError } = await b.mcp.call('run', {
    code: "console.log('before'); while (true) {}",
    timeoutMs: 1000,
    tab: id,
  });
  assert.ok(isError);
  assert.match(text, /before\nError: .*terminated/);
  assert.ok(Date.now() - started < 4000);
  assert.equal(await b.mcp.run('return 5', { tab: id }), 5);
});

test('a script that waits too long is stopped with its logs', async () => {
  const { text, isError } = await b.mcp.call('run', {
    code: "console.log('one'); await page.waitForTimeout(60000)",
    timeoutMs: 1000,
    tab: await b.open('/form'),
  });
  assert.ok(isError);
  assert.match(text, /one\nError: .*time limit/);
});

test('state survives between calls of a session and is not shared with others', async () => {
  const id = await b.open('/form');
  await b.mcp.run("state.x = { n: 1, field: page.locator('#i5') }", { tab: id });
  assert.equal(
    await b.mcp.run("await state.x.field.fill('kept'); return await state.x.field.inputValue()", {
      tab: id,
    }),
    'kept',
  );
  const other = await new McpClient(b.port).connect();
  assert.equal(await other.run('return typeof state.x', { tab: id }), 'undefined');
});

test('scripts have no network and no extension access', async () => {
  const code = `const net = await fetch('http://127.0.0.1:${b.port}/health').then(() => 'reached', () => 'blocked'); return [net, typeof globalThis.chrome?.runtime, typeof globalThis.chrome?.tabs]`;
  assert.deepEqual(await b.mcp.run(code, { tab: await b.open('/form') }), [
    'blocked',
    'undefined',
    'undefined',
  ]);
});

test('requests from web pages are refused', async () => {
  const url = `http://127.0.0.1:${b.port}/mcp`;
  const post = (headers) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{}',
    }).then((r) => r.status);
  assert.equal(await post({ origin: 'https://evil.example' }), 403);
  assert.equal(await post({ origin: 'null' }), 403);
  const reached = await b.mcp.run(
    `return await page.evaluate(() => fetch('${url}', {method:'POST', body:'{}'}).then((r) => r.status, () => 'blocked'))`,
    { tab: await b.open('/form') },
  );
  assert.equal(reached, 'blocked');
});
