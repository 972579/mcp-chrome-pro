/**
 * Pages with documents that never answer. Chrome does not run scripts in a document that stopped
 * loading before it had any content, and does not say so: the call just never ends. Pages built from
 * parts often keep such iframes as sandboxes for their code.
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';

const good = '<iframe name=good src="/inner"></iframe>';
const b = useBrowser(12439, {
  '/inner': '<title>Inner</title><input id=n value=old><button>In the good one</button>',
  // Headers without a body: the document is there, but it has no content.
  '/half': (_url, _request, response) => response.flushHeaders(),
  '/never': () => undefined,
  '/stuck': `<title>Stuck</title><h1>Outer</h1>${good}<iframe id=bad src="/half?token=s3cret"></iframe>`,
  '/stuck-other-site': (url, _request, response) =>
    response.end(
      `<title>Stuck</title><iframe id=bad src="http://localhost:${url.searchParams.get('port')}/half"></iframe><iframe name=good src="http://localhost:${url.searchParams.get('port')}/inner"></iframe>`,
    ),
  // Has its content only after everyone has stopped waiting for it.
  '/filled-late': (_url, _request, response) => {
    response.flushHeaders();
    setTimeout(() => response.end('<title>Late</title><button>In the late one</button>'), 5000);
  },
  '/revives': `<title>Revives</title>${good}<iframe name=late src="/filled-late"></iframe>`,
  '/all-stuck': `<title>All stuck</title>${'<iframe src="/half"></iframe>'.repeat(5)}`,
  '/pending': `<title>Pending</title>${good}<iframe id=pending src="/never"></iframe>`,
  '/blank': `<title>Blank</title>${good}<iframe id=blank></iframe><iframe id=doc srcdoc="<p>Text"></iframe><iframe id=box sandbox src="/inner"></iframe>`,
  '/plain': '<title>Plain</title><input id=text>',
  '/undrawn': '<title>Undrawn</title><h1>Here</h1><script>requestAnimationFrame=()=>0</script>',
});

// Requests that never end keep their connections, and Chrome opens only six to one site at a time.
// With the tabs of earlier tests still there, the next page would wait for a connection for ever.
afterEach(async () => {
  const pages = async () => {
    const { targetInfos } = await b.chrome.cdp('Target.getTargets');
    return targetInfos.filter(({ type, url }) => type === 'page' && url.startsWith('http'));
  };
  const close = ({ targetId }) => b.chrome.cdp('Target.closeTarget', { targetId });
  await Promise.all((await pages()).map(close));
  // Chrome answers before the tab is gone, and the next test must not get one that is closing.
  const isOpen = async () => /http/.test((await b.mcp.call('tabs', { action: 'list' })).text);
  while ((await pages()).length || (await isOpen()))
    await new Promise((resolve) => setTimeout(resolve, 20));
});

/** Open a page without waiting for its iframes. @returns {Promise<number>} Tab id. */
const open = async (client, path) => {
  const url = b.site.origin + path;
  const { text } = await client.call('tabs', { action: 'open', url, newTab: true });
  return Number(/\[tab (\d+)\]/.exec(text)[1]);
};
/** Measure a step. @returns {Promise<[any, number]>} Its result and the milliseconds it took. */
const timed = async (step) => {
  const started = Date.now();
  return [await step(), Date.now() - started];
};
/** Leaves the tab with a document that does not answer, and asks it something. */
const hang = `await page.evaluate(() => void setTimeout(() => (location.href = '/half')));
  await page.waitForTimeout(500); state.asked = true; await page.locator('h1').count();`;

// Stays the first test: only the first action in a browser makes the debugging bar appear.
test('a page that is not drawn does not hold up the first action', async () => {
  const tab = await b.open('/undrawn');
  await b.mcp.call('tabs', { action: 'activate', tab });
  const code = "await page.hover('h1'); return 1";
  const [value, ms] = await timed(() => b.mcp.run(code, { tab, timeoutMs: 9000 }));
  assert.equal(value, 1);
  assert.ok(ms < 5000, `${ms} ms`);
});

test('page.frames() leaves out an iframe that does not answer, and says so', async () => {
  const tab = await b.open('/stuck');
  const code = `for (let i = 0; i < 2; i++) await page.frames();
    const frames = await page.frames(); return await Promise.all(frames.map((f) => f.evaluate(() => location.pathname)))`;
  const [{ text, isError }, ms] = await timed(() => b.mcp.call('run', { tab, code }));
  assert.equal(isError, false, text);
  assert.match(text, /=> \["\/stuck","\/inner"\]/);
  assert.equal(text.match(/Note: page\.frames\(\)/g).length, 1, 'one note for all calls');
  assert.match(text, /left out 1 iframe that has not loaded or does not answer: \/half$/m);
  assert.ok(!text.includes('s3cret'));
  assert.ok(ms < 8000, `${ms} ms`);
});

test('a client is told once about each iframe that is left out of a tab', async () => {
  const [one, two] = await Promise.all([1, 2].map(() => new McpClient(b.port).connect()));
  const tab = await open(one, '/stuck');
  const list = async (client, target) =>
    (await client.call('run', { tab: target, code: 'return (await page.frames()).length' })).text;
  assert.match(await list(one, tab), /left out 1 iframe .*: \/half\n=> 2$/);
  assert.match(await list(one, tab), /^\[tab.*\n=> 2$/, 'nothing new');
  assert.match(await list(two, tab), /left out 1 iframe/, 'another client');
  assert.match(
    await list(one, await open(one, '/stuck?other')),
    /left out 1 iframe/,
    'another tab',
  );
  await one.run(
    "await page.evaluate(() => { const f = document.createElement('iframe'); f.src = '/never'; document.body.append(f); })",
    { tab },
  );
  assert.match(await list(one, tab), /left out 2 iframes .*: \/never, \/half\n/, 'one more');
});

test('an iframe that never answers is not waited for every time', async () => {
  const tab = await b.open('/stuck');
  const code = `const times = []; for (let i = 0; i < 4; i++) { const from = Date.now(); await page.frames(); times.push(Date.now() - from); }
    return [times, (await page.frames()).map((f) => f.name())]`;
  const { text } = await b.mcp.call('run', { tab, code });
  const [times, names] = JSON.parse(text.slice(text.indexOf('=> ') + 3));
  assert.ok(times.at(-1) < 500, `${times} ms`);
  assert.deepEqual(names, ['', 'good']);
  assert.match(text, /left out 1 iframe/);
  const [snapshot, ms] = await timed(() => b.mcp.call('snapshot', { tab, full: true }));
  assert.match(snapshot.text, /In the good one/);
  assert.ok(ms < 700, `snapshot: ${ms} ms`);
});

test('an iframe that answers late after all is there again', async () => {
  const tab = await open(b.mcp, '/revives');
  const code = `const names = async () => (await page.frames()).map((f) => f.name()).join();
    const first = await names(); const from = Date.now(); let last = first;
    while (last === first && Date.now() - from < 12000) { last = await names(); await page.waitForTimeout(50); }
    return [first, last, await page.frameLocator('[name=late]').getByRole('button').innerText()]`;
  const value = await b.mcp.run(code, { tab });
  assert.deepEqual(value, [',good', ',good,late', 'In the late one']);
  assert.match(
    (await b.mcp.call('snapshot', { tab, full: true })).text,
    /button "In the late one"/,
  );
});

test('an iframe that does not answer hardly slows down work in the others', async () => {
  for (const path of ['/stuck', `/stuck-other-site?port=${b.site.port}`]) {
    const tab = await b.open(path);
    const code = `const f = page.frameLocator('[name=good]'); for (let i = 0; i < 5; i++) await f.locator('#n').fill('new' + i);
      return [await f.locator('#n').inputValue(), await f.locator('#n').evaluate((e) => e.value)]`;
    const [value, ms] = await timed(() => b.mcp.run(code, { tab }));
    assert.deepEqual(value, ['new4', 'new4']);
    assert.ok(ms < 5000, `${path}: ${ms} ms`);
  }
});

test('snapshots, labels and hints go on without the iframe that does not answer', async () => {
  const tab = await open(b.mcp, '/stuck');
  const [snapshot, ms] = await timed(() => b.mcp.call('snapshot', { tab, full: true }));
  assert.match(snapshot.text, /heading "Outer"[\s\S]*In the good one/);
  assert.ok(ms < 4000, `snapshot: ${ms} ms`);
  const [labels, labelsMs] = await timed(() => b.mcp.call('screenshot', { tab, labels: true }));
  assert.match(labels.text, /In the good one/);
  assert.ok(labelsMs < 5000, `labels: ${labelsMs} ms`);
  const [missing, missingMs] = await timed(() =>
    b.mcp.call('run', { tab, code: "await page.click('#n', { timeout: 500 })" }),
  );
  assert.match(missing.text, /inside an iframe/);
  assert.ok(missingMs < 4000, `hint: ${missingMs} ms`);
});

test('a hint takes no longer when several iframes do not answer', async () => {
  const tab = await open(b.mcp, '/all-stuck');
  const code = "await page.click('#n', { timeout: 100 })";
  const [{ text }, ms] = await timed(() => b.mcp.call('run', { tab, code }));
  assert.match(text, /no element matches/);
  assert.ok(ms < 1500, `${ms} ms`);
});

test('an iframe that has not loaded is not mistaken for the one next to it', async () => {
  const tab = await b.open('/pending');
  const code = "await page.frameLocator('#pending').locator('#n').fill('wrong', { timeout: 1200 })";
  const { text, isError } = await b.mcp.call('run', { tab, code });
  assert.ok(isError);
  assert.match(text, /the iframe has not loaded or does not answer/);
  const read = "return await page.frameLocator('[name=good]').locator('#n').inputValue()";
  assert.equal(await b.mcp.run(read, { tab }), 'old');
  const listed = await b.mcp.call('run', {
    tab,
    code: 'return (await page.frames()).map((f) => f.name())',
  });
  assert.match(listed.text, /left out 1 iframe .*: \/never\n=> \["","good"\]/);
});

test('iframes without an address or with a sandbox are listed without a note', async () => {
  const tab = await b.open('/blank');
  const code = "await page.waitForLoadState('load'); return (await page.frames()).length";
  const { text } = await b.mcp.call('run', { tab, code });
  assert.match(text, /=> 5$/);
  assert.doesNotMatch(text, /Note:/);
});

test('a script that runs out of time in such a page frees the tab and keeps state', async () => {
  const [one, two] = await Promise.all([
    new McpClient(b.port).connect(),
    new McpClient(b.port).connect(),
  ]);
  const tab = await open(one, '/plain');
  const { text } = await one.call('run', { tab, code: hang, timeoutMs: 2000 });
  assert.match(text, /reached its time limit of 2000ms/);
  const [asked, ms] = await timed(() => one.run('return state.asked', { tab }));
  assert.equal(asked, true, 'the worker was not terminated');
  assert.ok(ms < 3000, `own next script: ${ms} ms`);
  const [other, otherMs] = await timed(() => two.run('return 1', { tab }));
  assert.equal(other, 1);
  assert.ok(otherMs < 3000, `other client: ${otherMs} ms`);
});

test('a cancelled call in such a page frees the tab', async () => {
  const client = await new McpClient(b.port).connect();
  const tab = await open(client, '/plain');
  const call = client.post({
    id: 'stuck',
    method: 'tools/call',
    params: { name: 'run', arguments: { code: hang, tab } },
  });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await client.post({ method: 'notifications/cancelled', params: { requestId: 'stuck' } });
  await call;
  const [asked, ms] = await timed(() => client.run('return state.asked', { tab }));
  assert.equal(asked, true);
  assert.ok(ms < 3000, `${ms} ms`);
});

test('a promise that a script gave up on does not keep the tab', async () => {
  const client = await new McpClient(b.port).connect();
  const tab = await open(client, '/plain');
  const code = `await page.evaluate(() => void setTimeout(() => (location.href = '/half'))); await page.waitForTimeout(500);
    await Promise.race([page.locator('h1').count(), new Promise((_, no) => setTimeout(() => no(new Error('gave up')), 300))])`;
  assert.match((await client.call('run', { tab, code })).text, /gave up/);
  const [value, ms] = await timed(() => client.run('return 1', { tab }));
  assert.equal(value, 1);
  assert.ok(ms < 4000, `${ms} ms`);
});

test('text that is still being typed stops with its script', async () => {
  const client = await new McpClient(b.port).connect();
  const tab = await open(client, '/plain');
  const { text } = await client.call('run', {
    tab,
    timeoutMs: 1000,
    code: "await page.type('#text', 'x'.repeat(200000))",
  });
  assert.match(text, /time limit/);
  const code = `const read = () => page.inputValue('#text'); const before = await read();
    await page.waitForTimeout(500); return [before.length > 0, before.length < 200000, (await read()) === before]`;
  assert.deepEqual(await client.run(code, { tab }), [true, true, true]);
});
