/** Several clients in one browser. Every test uses pages of its own, told apart by their query. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { repoRoot } from '../lib/chrome.mjs';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';

const page = `<title>Page</title><input id=a><input id=b><button id=go onclick="log.push(a.value+'/'+b.value)">Go</button><button id=late disabled onclick="log.push('late')">Late</button><script>window.log=[]</script>`;
const b = useBrowser(12424, {
  ...Object.fromEntries(
    ['same', 'query', 'shared', 'leftover', 'gone', 'back', 'stdio', 'read'].map((name) => [
      `/${name}`,
      page,
    ]),
  ),
  // Pages with a title of their own, one of which a script leaves for the other.
  '/first': page.replace('Page', 'First'),
  '/second': page.replace('Page', 'Second'),
  '/aside': page.replace('Page', 'Aside'),
  '/export': '<title>Export</title><a id=get download>Export</a>',
  // The first client's file takes longer to start, so without turns it would get the other one.
  '/file': (url, _request, response) => {
    const name = url.searchParams.get('name');
    const send = () => {
      response.setHeader('content-disposition', `attachment; filename="${name}.txt"`);
      response.end(name);
    };
    setTimeout(send, name === 'first' ? 300 : 0);
  },
});

const agent = () => new McpClient(b.port).connect();
const tabIn = (text) => Number(/\[tab (\d+)\]/.exec(text)[1]);
/** Open a page as one client. @returns {Promise<{tab: number, text: string}>} */
const open = async (client, address, more) => {
  const url = b.site.origin + address;
  const { text } = await client.call('tabs', { action: 'open', url, ...more });
  return { tab: tabIn(text), text };
};
/** Script that submits a name ten times and returns everything the page received. */
const submit = (name) => `for (let i = 0; i < 10; i++) {
    await page.fill('#a', '${name}'); await page.fill('#b', '${name}'); await page.click('#go');
  }
  return await page.evaluate(() => log)`;

test('clients that ask for the same page get a tab each', async () => {
  const [one, two] = await Promise.all([agent(), agent()]);
  const url = `${b.site.origin}/same`;
  const results = await Promise.all([
    one.run(submit('one'), { url }),
    two.run(submit('two'), { url }),
  ]);
  assert.deepEqual(results, [Array(10).fill('one/one'), Array(10).fill('two/two')]);
  // Each one comes back to its own tab, and a third client is told why it gets a new one.
  assert.deepEqual(await one.run('return await page.evaluate(() => log[0])', { url }), 'one/one');
  const { text } = await open(await agent(), '/same');
  assert.match(text, /\(opened\)\nNote: .*another client is using tab \d+/);
});

test('a tab in use is not navigated to another query', async () => {
  const [one, two] = [await agent(), await agent()];
  await one.run("await page.fill('#a', 'draft')", { url: `${b.site.origin}/query?id=1` });
  const other = await open(two, '/query?id=2');
  assert.match(other.text, /\(opened\)/);
  assert.equal(
    await one.run("return new URL(page.url()).search + await page.inputValue('#a')"),
    '?id=1draft',
  );
  // For the client itself nothing changes: its own tab is navigated.
  const { tab, text } = await open(two, '/query?id=3');
  assert.equal(tab, other.tab);
  assert.match(text, /\(navigated\)/);
});

test('scripts on a shared tab run one after another', async () => {
  const [one, two] = [await agent(), await agent()];
  const { tab } = await open(one, '/shared');
  await Promise.all([one.run(submit('one'), { tab }), two.run(submit('two'), { tab })]);
  const log = await one.run('return await page.evaluate(() => log)', { tab });
  assert.equal(log.length, 20);
  assert.deepEqual([...new Set(log)].sort(), ['one/one', 'two/two']);
  assert.equal(log.lastIndexOf(log[0]), 9, `interleaved: ${log.join(' ')}`);
});

test('a page that another script has left meanwhile is looked for again', async (t) => {
  const { origin } = b.site;
  const write = (page) =>
    `const p = ${page}; await p.fill('#a', 'mine'); return [p.id, new URL(p.url()).pathname, await p.title()]`;
  /** How a script can ask for the first page, given its address with a query of its own. */
  const ways = {
    url: (url) => [write('page'), { url }],
    title: (_url, id) => [write('page'), { tab: `First ${id}` }],
    'tabs.open': (url, _id, own) => [write(`await tabs.open('${url}')`), { tab: own }],
    'tabs.use': (_url, id, own) => [write(`await tabs.use('First ${id}')`), { tab: own }],
  };
  for (const [name, way] of Object.entries(ways))
    await t.test(name, async () => {
      const [one, two] = [await agent(), await agent()];
      const id = name.replace('.', '');
      const url = `${origin}/first?${id}`;
      const { tab } = await open(one, `/first?${id}`, { newTab: true });
      const { tab: own } = await open(two, `/aside?${id}`, { newTab: true });
      await one.run(`await page.evaluate((id) => { document.title += ' ' + id; }, '${id}')`, {
        tab,
      });
      await two.run('return 1', { tab });
      await two.run('return 1', { tab: own });
      const leaving = one.run(
        `await page.waitForTimeout(400); await page.goto('${origin}/second?${id}')`,
        { tab },
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      const [code, args] = way(url, id, own);
      const { text, isError } = await two.call('run', { code, ...args });
      await leaving;
      assert.equal(await one.run("return page.inputValue('#a')", { tab }), '', text);
      // An address can be opened once more, a title cannot. A page that was not found does not
      // become the one of scripts that name none.
      const isGone = name === 'title' || name === 'tabs.use';
      await two.run("await page.fill('#a', 'next')");
      assert.equal(await one.run("return page.inputValue('#a')", { tab }), '', 'the next script');
      assert.equal(await two.run('return page.title()'), isGone ? 'Aside' : 'First');
      if (isGone) {
        assert.ok(isError, text);
        assert.match(text, /No open tab matches "First/);
      } else {
        assert.match(text, /"\/first","First"/);
        assert.doesNotMatch(text, new RegExp(`=> \\[${tab},`));
      }
      await Promise.all([one.close(), two.close()]);
    });
});

test('a tab that is not used after all is free for others at once', async () => {
  const { origin } = b.site;
  const [one, two] = [await agent(), await agent()];
  const { tab } = await open(one, '/first?free', { newTab: true });
  await two.run('return 1', { tab });
  const leaving = one.run(
    `await page.waitForTimeout(400); await page.goto('${origin}/second?free')`,
    { tab },
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  const long = two.run('await page.waitForTimeout(3000); return page.title()', {
    url: `${origin}/first?free`,
  });
  await leaving;
  const started = Date.now();
  assert.equal(await one.run('return page.title()', { tab }), 'Second');
  assert.ok(Date.now() - started < 1500, `${Date.now() - started} ms`);
  assert.equal(await long, 'First');
});

test('a tab that is named by its number stays the one, and its address is the present one', async () => {
  const { origin } = b.site;
  const [one, two] = [await agent(), await agent()];
  const { tab } = await open(one, '/first?number', { newTab: true });
  const { tab: own } = await open(two, '/aside?number', { newTab: true });
  await two.run('return 1', { tab });
  const leaving = one.run(
    `await page.waitForTimeout(400); await page.goto('${origin}/second?number')`,
    { tab },
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  const code = `const p = await tabs.use(${tab}); return [p.id, p.url(), await p.title()]`;
  assert.deepEqual(await two.run(code, { tab: own }), [tab, `${origin}/second?number`, 'Second']);
  await leaving;
});

test('a page that a script keeps in state waits for its turn as well', async () => {
  const [one, two] = [await agent(), await agent()];
  const { tab: own } = await open(one, '/query?own');
  const { tab } = await open(two, '/query?kept');
  await one.run(`state.kept = await tabs.use(${tab}); state.field = state.kept.locator('#a')`, {
    tab: own,
  });
  const holding = two.run(
    "await page.fill('#a', 'two'); await page.waitForTimeout(500); return page.inputValue('#a')",
    { tab },
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  // Both at once must not take the tab twice.
  const code = "await Promise.all([state.field.fill('one'), state.kept.title()]); return 'done'";
  assert.equal(await one.run(code, { tab: own }), 'done');
  assert.equal(await holding, 'two');
  assert.equal(await two.run("return page.inputValue('#a')", { tab }), 'one');
  // A page that was closed meanwhile is named as such, without a note about the debugger.
  await two.call('tabs', { action: 'close', tab });
  const { text } = await one.call('run', { tab: own, code: 'await state.kept.title()' });
  assert.match(text, new RegExp(`Error: .*Tab ${tab} is closed`));
  assert.doesNotMatch(text, /Note/);
});

test('calls next to a script do not take its tab to another address', async () => {
  const calls = [
    ['snapshot', {}],
    ['screenshot', {}],
    ['tabs', { action: 'open' }],
  ];
  await Promise.all(
    calls.map(async ([name, args]) => {
      const client = await agent();
      const { tab } = await open(client, `/query?of=${name}`, { newTab: true });
      const script = client.run(
        "await page.waitForTimeout(400); await page.fill('#a', 'mine'); return [page.url(), await page.inputValue('#a')]",
        { tab },
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      const url = `${b.site.origin}/query?next=${name}`;
      const next = await client.call(name, { ...args, url });
      assert.match(next.text, new RegExp(`next=${name}`));
      assert.match(next.text, new RegExp(`a script of yours is using tab ${tab},`));
      assert.deepEqual(await script, [`${b.site.origin}/query?of=${name}`, 'mine']);
      // Once it has ended, the tab is used again, also right after its answer.
      for (const i of [1, 2, 3]) {
        await client.run('return 1', { tab });
        const { text } = await client.call(name, { ...args, url: `${url}&again=${i}` });
        assert.match(text, new RegExp(`again=${i}`));
        assert.doesNotMatch(text, /new tab/);
      }
    }),
  );
});

test('reading a tab does not wait for the script of another client', async () => {
  const [one, two] = [await agent(), await agent()];
  const { tab } = await open(one, '/read');
  const script = one.run("await page.waitForTimeout(1500); return 'done'", { tab });
  const started = Date.now();
  const { text } = await two.call('snapshot', { tab });
  assert.match(text, /button "Go"/);
  assert.ok(Date.now() - started < 1000);
  assert.equal(await script, 'done');
});

test('a step that a script did not wait for cannot act in the next script', async () => {
  const [one, two] = [await agent(), await agent()];
  const { tab } = await open(one, '/leftover');
  await one.run("page.click('#late', { timeout: 5000 }).catch(() => {}); return 1", { tab });
  const code = `await page.evaluate(() => void (late.disabled = false)); await page.waitForTimeout(300);
    return await page.evaluate(() => log)`;
  assert.deepEqual(await two.run(code, { tab }), []);
});

test('nothing happens in the page after the answer to a script', async () => {
  const [one, two] = [await agent(), await agent()];
  const { tab } = await open(one, '/leftover?answer');
  const { tab: other } = await open(two, '/query?answer');
  /** What the page got until now, and later. */
  const seen = async () => {
    const read = () => one.run('return [await page.evaluate(() => log.length)]', { tab });
    const now = await read();
    await new Promise((resolve) => setTimeout(resolve, 700));
    return [...now, ...(await read())];
  };
  const run = async (code) => (await one.call('run', { tab, code })).text;
  const soon =
    'await page.evaluate(() => { log.length = 0; late.disabled = true; setTimeout(() => (late.disabled = false), 300); });';

  // One of two steps fails while the other waits, for the page or for another client.
  const holding = two.run("await page.waitForTimeout(600); return page.inputValue('#a')", {
    tab: other,
  });
  const failed =
    await run(`${soon} const field = tabs.use(${other}).then((right) => right.fill('#a', 'late'));
    await Promise.all([page.click('#late'), field, page.click('#none', { timeout: 60 })])`);
  assert.match(failed, /Error: click "#none"/);
  assert.match(failed, /Stopped by the error, so look whether it had an effect.*: click "#late"/);
  assert.deepEqual(await seen(), [0, 0]);
  assert.equal(await holding, '');
  assert.equal(await two.run("return page.inputValue('#a')", { tab: other }), '');

  // A step that nobody waited for is done before the answer, or never.
  const forgotten = await run(`${soon} page.click('#late'); return 'end'`);
  assert.match(forgotten, /ended without waiting for click "#late" \(done\)\. Put await before/);
  assert.match(forgotten, /=> end/);
  assert.deepEqual(await seen(), [1, 1]);
  const never = await run(`${soon.replace('300', '1300')} page.click('#late'); return 'end'`);
  assert.match(never, /click "#late" \(stopped\)/);
  assert.deepEqual(await seen(), [0, 0]);
  assert.doesNotMatch(await run("await page.click('#late'); return 1"), /Note|Stopped/);
});

test('nothing that a script leaves behind acts in the next one', async () => {
  const one = await agent();
  const { tab } = await open(one, '/query?left');
  const { tab: other } = await open(one, '/query?right');
  const value = async (of) => one.run("return page.inputValue('#a')", { tab: of });

  await one.run("setTimeout(() => page.fill('#a', 'timer'), 100); return 1", { tab });
  assert.equal(await one.run("await page.waitForTimeout(300); return 'over'", { tab }), 'over');
  assert.equal(await value(tab), '');

  // One of two branches fails. The other is on a tab that the next script does not use.
  const branches = `const right = await tabs.use(${other});
    const work = async () => { for (let i = 0; i < 20; i++) { try { await right.fill('#a', 'step ' + i); } catch {} await new Promise((resolve) => setTimeout(resolve, 40)); } };
    await Promise.all([work(), page.click('#none', { timeout: 150 })])`;
  await assert.rejects(one.run(branches, { tab }), /#none/);
  const last = await value(other);
  assert.match(last, /^step \d$/, 'the branch had begun');
  await one.run('await page.waitForTimeout(500)', { tab });
  assert.equal(await value(other), last);

  // A promise in `state` does not keep a later script waiting.
  await one.run("state.job = page.waitForSelector('#none'); state.job.catch(() => {})", { tab });
  await assert.rejects(one.run('await state.job', { tab }), /has ended/);
});

test('a client that disconnects frees its tab at once', async () => {
  const [one, two] = [await agent(), await agent()];
  const { tab } = await open(one, '/gone');
  const abandoned = one.call('run', { tab, code: 'await page.waitForTimeout(20000)' });
  abandoned.catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const started = Date.now();
  const next = two.run('return page.id', { tab });
  await one.close();
  assert.equal(await next, tab);
  assert.ok(Date.now() - started < 5000);
  await two.close();
  assert.equal((await open(await agent(), '/gone')).tab, tab);
});

test('a new conversation gets the tab back two minutes after the last step', async () => {
  const { tab } = await open(await agent(), '/back');
  const { targetInfos } = await b.chrome.cdp('Target.getTargets');
  const worker = targetInfos.find(
    (t) => t.type === 'service_worker' && t.url.includes(b.chrome.extensionId),
  );
  const { sessionId } = await b.chrome.cdp('Target.attachToTarget', {
    targetId: worker.targetId,
    flatten: true,
  });
  const inWorker = (expression) => b.chrome.cdp('Runtime.evaluate', { expression }, sessionId);
  await inWorker('globalThis.realNow = Date.now; Date.now = () => realNow() + 121000');
  try {
    // The first client never said goodbye.
    const { tab: again, text } = await open(await agent(), '/back');
    assert.equal(again, tab);
    assert.match(text, /\(reused\)/);
  } finally {
    await inWorker('Date.now = realNow');
  }
});

test('a stdio client frees its tab when it exits', async () => {
  const child = spawn(
    process.execPath,
    [path.join(repoRoot, 'packages/bridge/dist/cli.js'), 'stdio'],
    {
      env: { ...process.env, MCP_CHROME_PRO_PORT: String(b.port) },
      stdio: ['pipe', 'pipe', 'inherit'],
    },
  );
  const answer = new Promise((resolve) => {
    let output = '';
    child.stdout.on('data', (data) => {
      output += data;
      const line = output.split('\n').find((text) => text.includes('"id":2'));
      if (line) resolve(JSON.parse(line).result.content[0].text);
    });
  });
  const send = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const clientInfo = { name: 'e2e', version: '0' };
  send({
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo },
  });
  send({ method: 'notifications/initialized' });
  const url = `${b.site.origin}/stdio`;
  send({
    id: 2,
    method: 'tools/call',
    params: { name: 'tabs', arguments: { action: 'open', url } },
  });
  const tab = tabIn(await answer);
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.stdin.end();
  await exited;
  assert.equal((await open(await agent(), '/stdio')).tab, tab);
});

test('downloads that start at the same time are not mixed up', async () => {
  const [one, two] = [await agent(), await agent()];
  const download = (name) => `await page.evaluate(() => void (get.href = '/file?name=${name}'));
    return (await page.waitForDownload(() => page.click('#get'))).url.split('=').pop()`;
  const tabs = [
    (await open(one, '/export', { newTab: true })).tab,
    (await open(two, '/export', { newTab: true })).tab,
  ];
  const got = await Promise.all([
    one.run(download('first'), { tab: tabs[0] }),
    two.run(download('second'), { tab: tabs[1] }),
  ]);
  assert.deepEqual(got, ['first', 'second']);
  // A step that fails gives up its turn at once, and one script can start two downloads.
  const both = `await page.waitForDownload(() => page.click('#none', { timeout: 100 })).catch(() => {});
    const get = (name) => page.waitForDownload(async () => {
      await page.evaluate((n) => void (document.getElementById('get').href = '/file?name=' + n), name);
      await page.click('#get');
    });
    return (await Promise.all([get('first'), get('third')])).map((file) => file.url.split('=').pop())`;
  const started = Date.now();
  assert.deepEqual(await one.run(both, { tab: tabs[0] }), ['first', 'third']);
  assert.ok(Date.now() - started < 5000);
});
