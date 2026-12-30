/** Scripts and calls that lose the page: the user ends the debugging, or the page stops answering. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';
import { workerOf } from '../lib/worker.mjs';

const page = (title, body = '') => `<!doctype html><title>${title}</title>${body}`;
/** Queries that the page with a draft was loaded with. */
const drafts = [];
const b = useBrowser(12451, {
  '/draft': (url, _request, response) => {
    drafts.push(url.search);
    response.end(page('Draft', '<input id=text>'));
  },
  '/queue': page(
    'Queue',
    '<button id=go onclick="n.textContent=Number(n.textContent)+1">Go</button><p id=n>0</p>',
  ),
  '/elsewhere': page('Elsewhere'),
  '/plain': page('Plain', '<h1>Plain</h1><input id=text>'),
  '/dialog': page('Dialog', '<h1>Dialog</h1>'),
  '/wide': page('Wide'),
  '/reloads': page('Reloads', '<h1>Reloads</h1>'),
  '/ended': page('Ended', '<h1>Ended</h1><input id=text>'),
  '/dropped': page('Dropped', '<h1>Dropped</h1>'),
  '/replaced': page('Replaced', '<h1>Replaced</h1>'),
  '/hang': page('Hang', '<h1>Hang</h1>'),
  '/other': page('Other', '<style>.a{color:red!important}</style><p class=a>Text</p>'),
  '/media': page('Media', '<p>Text</p>'),
  '/requests': page('Requests', '<script>setInterval(()=>fetch("/ping"),100)</script>'),
  '/ping': (_url, _request, response) => response.end('ok'),
});
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Tabs that a debugger is attached to. */
const attached = `chrome.debugger.getTargets().then((all) => all.filter((t) => t.attached && t.type === 'page').map((t) => t.tabId))`;
/** Does what Chrome does when the user presses "Cancel" on its debugging bar. */
const cancel = (tab) =>
  `chrome.debugger.detach({ tabId: ${tab} }).then(() => chrome.debugger.onDetach.dispatch({ tabId: ${tab} }, 'canceled_by_user'))`;

/** A client of its own for each test, because the scripts of one run one after another. */
const client = () => new McpClient(b.port).connect();

describe('while a page is lost', { concurrency: true }, () => {
  test('"Cancel" on the debugging bar stops the script, and it does not connect again', async () => {
    const mcp = await client();
    const inWorker = await workerOf(b.chrome);
    const tab = await b.open('/plain');
    const started = Date.now();
    const running = mcp.call('run', {
      tab,
      code: "await page.setViewportSize({ width: 500, height: 500 }); for (let i = 0; i < 100; i++) { await page.fill('#text', String(i)); await page.waitForTimeout(100); }",
    });
    await wait(700);
    await inWorker(cancel(tab));
    const { text, isError } = await running;
    assert.ok(isError);
    assert.match(text, /pressed "Cancel" on Chrome's debugging bar/);
    assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
    await wait(300);
    assert.ok(!(await inWorker(attached)).includes(tab));
    // The next call may connect, because somebody has decided to go on.
    assert.equal(await mcp.run("return await page.textContent('h1')", { tab }), 'Plain');
    assert.ok((await inWorker(attached)).includes(tab));
  });

  test('"Cancel" also counts for scripts that were waiting for the tab then', async () => {
    const inWorker = await workerOf(b.chrome);
    const tab = await b.open('/queue');
    const [one, two] = [await client(), await client()];
    const holds = one.call('run', { tab, code: 'await page.waitForTimeout(9000)' });
    await wait(300);
    const click = "await page.click('#go'); return page.textContent('#n')";
    // One of another client, and one of the same, which waits for its turn in the session.
    const queued = [two, one].map((mcp) => mcp.call('run', { tab, code: click }));
    // This one is at work elsewhere, and comes to the tab only afterwards.
    const elsewhere = await b.open('/elsewhere');
    const later = (await client()).call('run', {
      tab: elsewhere,
      code: `await page.waitForTimeout(1500); const other = await tabs.use(${tab}); await other.click('#go')`,
    });
    await wait(500);
    await inWorker(cancel(tab));
    assert.match((await holds).text, /pressed "Cancel"/);
    for (const { text, isError } of await Promise.all([...queued, later])) {
      assert.ok(isError, text);
      assert.match(text, /pressed "Cancel" on Chrome's debugging bar/);
    }
    // Whoever decides after that to go on may do so, and finds that nothing was clicked.
    assert.equal(await two.run(click, { tab }), 1);
  });

  test('after "Cancel" no script that was waiting brings the tab to another address', async () => {
    const inWorker = await workerOf(b.chrome);
    const mcp = await client();
    const url = `${b.site.origin}/draft?x=`;
    // Opened by the same client, because one leaves the tabs of others alone anyway.
    const open = async (path) => {
      const { text } = await mcp.call('tabs', { action: 'open', url: b.site.origin + path });
      return Number(/\[tab (\d+)\]/.exec(text)[1]);
    };
    const [tab, elsewhere] = [await open('/draft?x=1'), await open('/elsewhere?draft')];
    const holds = mcp.call('run', {
      tab,
      code: "await page.fill('#text', 'not saved'); await page.waitForTimeout(9000)",
    });
    await wait(300);
    // Both would use the tab again, because it shows the same page with another query.
    const queued = [
      mcp.call('run', { url: `${url}2`, code: 'return 1' }),
      mcp.call('run', { tab: elsewhere, code: `await tabs.open('${url}3')` }),
    ];
    await wait(400);
    await inWorker(cancel(tab));
    assert.match((await holds).text, /pressed "Cancel"/);
    for (const { text, isError } of await Promise.all(queued)) {
      assert.ok(isError, text);
      assert.match(text, /pressed "Cancel" on Chrome's debugging bar/);
    }
    assert.deepEqual(drafts, ['?x=1']);
    const read = "return page.inputValue('#text')";
    assert.equal(await mcp.run(read, { tab }), 'not saved');
    // A script that was sent after that may do it.
    assert.equal(await mcp.run('return 2', { url: `${url}2` }), 2);
    assert.deepEqual(drafts, ['?x=1', '?x=2']);
  });

  test('a recording says that it was cut off', async () => {
    const mcp = await client();
    const inWorker = await workerOf(b.chrome);
    const tab = await b.open('/requests');
    await mcp.run(
      "await page.network.start(); await page.waitForRequest('/ping'); await page.waitForTimeout(100)",
      { tab },
    );
    await inWorker(cancel(tab));
    await wait(300);
    assert.ok(!(await inWorker(attached)).includes(tab));
    const { text } = await mcp.call('run', { tab, code: 'return await page.network.stop()' });
    assert.match(text, /Note: the recording ended when the user pressed "Cancel"/);
    assert.match(text, /\/ping/);
  });

  test('a screenshot of a page that hangs is an error soon and lets go of the tab', async () => {
    const mcp = await client();
    const inWorker = await workerOf(b.chrome);
    const tab = await b.open('/hang');
    // The script gives up after a second, and the page goes on for much longer.
    const hang =
      'await page.evaluate(() => { const end = Date.now() + 22000; while (Date.now() < end); })';
    const { text: stopped } = await mcp.call('run', { tab, code: hang, timeoutMs: 1000 });
    assert.match(stopped, /time limit of 1000ms/);
    const started = Date.now();
    const { text, isError } = await mcp.call('screenshot', { tab });
    assert.ok(isError);
    assert.match(text, /the page does not answer/);
    assert.ok(Date.now() - started < 13_000, `${Date.now() - started} ms`);
    await wait(10_500);
    assert.ok(!(await inWorker(attached)).includes(tab));
  });

  test('a page with an open dialog is an error soon, and the tab is free again', async () => {
    const [mcp, other] = await Promise.all([client(), client()]);
    const inWorker = await workerOf(b.chrome);
    const tab = await b.open('/dialog');
    // Without a debugger, Chrome closes dialogs by itself when nobody sees them.
    await inWorker(`(async () => { const target = { tabId: ${tab} }; await chrome.debugger.attach(target, '1.3'); await chrome.debugger.sendCommand(target, 'Page.enable');
      chrome.debugger.sendCommand(target, 'Runtime.evaluate', { expression: "confirm('Sure?')" }).catch(() => 0);
      await new Promise((resolve) => setTimeout(resolve, 400)); await chrome.debugger.detach(target); })()`);
    const started = Date.now();
    const code = "return await page.textContent('h1')";
    const { text, isError } = await mcp.call('run', { tab, code });
    assert.ok(isError);
    assert.match(text, /does not answer, so nothing was done\. Perhaps a dialog/);
    assert.ok(Date.now() - started < 13_000, `${Date.now() - started} ms`);
    // Neither the tab nor the client is locked once the page is there again.
    await inWorker(`chrome.tabs.reload(${tab}).then(() => 1)`);
    await wait(500);
    assert.equal(await other.run(code, { tab }), 'Dialog');
    assert.equal(await mcp.run(code, { tab }), 'Dialog');
  });

  test('another colour scheme lasts until the script ends', async () => {
    const mcp = await client();
    const tab = await b.open('/media');
    const dark = "matchMedia('(prefers-color-scheme: dark)').matches";
    const before = await mcp.run(`return await page.evaluate(() => ${dark})`, { tab });
    const code = `await page.emulateMedia({ colorScheme: '${before ? 'light' : 'dark'}' }); return await page.evaluate(() => ${dark})`;
    assert.equal(await mcp.run(code, { tab }), !before);
    assert.equal(await mcp.run(`return await page.evaluate(() => ${dark})`, { tab }), before);
  });
});

// These change how the extension talks to Chrome, so nothing else may happen meanwhile.
test('a picture is taken again when the page is replaced meanwhile', async () => {
  const mcp = await client();
  const inWorker = await workerOf(b.chrome);
  const tab = await b.open('/replaced');
  await inWorker(`(() => { const send = chrome.debugger.sendCommand; let left = 2; globalThis.replace = () => { chrome.debugger.sendCommand = send; };
      chrome.debugger.sendCommand = (...args) => { const answer = Reflect.apply(send, chrome.debugger, args);
        if (args[0].tabId === ${tab} && args[1] === 'Page.captureScreenshot' && left-- > 0) chrome.tabs.reload(${tab}); return answer; }; })()`);
  try {
    const started = Date.now();
    const { text, images, isError } = await mcp.call('screenshot', { tab });
    assert.equal(isError, false, text);
    assert.equal(images.length, 1);
    assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);
  } finally {
    await inWorker('replace()');
  }
});

test('styles are tried out although they cannot be explained', async () => {
  const mcp = await client();
  const inWorker = await workerOf(b.chrome);
  const tab = await b.open('/other');
  await inWorker(`(() => { const send = chrome.debugger.sendCommand; globalThis.restore = () => { chrome.debugger.sendCommand = send; };
    chrome.debugger.sendCommand = (...args) => args[1] === 'CSS.enable' ? Promise.reject(new Error('Not now')) : Reflect.apply(send, chrome.debugger, args); })()`);
  const left = "return await page.evaluate(() => document.querySelector('.a').getAttributeNames())";
  try {
    const { text, isError } = await mcp.call('run', {
      tab,
      code: "return await page.css.preview('.a', { color: 'blue', opacity: 0.5 })",
    });
    assert.equal(isError, false, text);
    assert.match(text, /opacity: 1 → 0\.5/);
    assert.match(text, /color: did not change, which could not be explained: Not now/);
    assert.deepEqual(await mcp.run(left, { tab }), ['class']);
    const inspected = await mcp.call('run', { tab, code: "return await page.inspect('.a')" });
    assert.match(inspected.text, /Error: Not now/);
    assert.deepEqual(await mcp.run(left, { tab }), ['class']);
  } finally {
    await inWorker('restore()');
  }
});

test('a connection that Chrome drops at once is not taken for "Cancel"', async () => {
  const mcp = await client();
  const inWorker = await workerOf(b.chrome);
  const tab = await b.open('/dropped');
  // Chrome does this while the debugging bar of another extension with the same name is up.
  await inWorker(`(() => { const attach = chrome.debugger.attach; let left = 1; globalThis.reattach = () => { chrome.debugger.attach = attach; };
    chrome.debugger.attach = async (...args) => { await Reflect.apply(attach, chrome.debugger, args); if (left-- <= 0) return;
      await chrome.debugger.detach(args[0]); chrome.debugger.onDetach.dispatch(args[0], 'canceled_by_user'); }; })()`);
  try {
    const { text } = await mcp.call('run', { tab, code: "return await page.textContent('h1')" });
    assert.match(text, /=> Dropped$/);
    assert.doesNotMatch(text, /Note/);
  } finally {
    await inWorker('reattach()');
  }
});

test('a command that comes right after the end of the connection says so in plain words', async () => {
  const mcp = await client();
  const inWorker = await workerOf(b.chrome);
  const tab = await b.open('/ended');
  const running = mcp.call('run', {
    tab,
    code: "await page.fill('#text', 'a'); await page.waitForTimeout(600); return await page.inspect('h1')",
  });
  await wait(400);
  // Chrome ends the connection first and tells the extension after that.
  await inWorker(`chrome.debugger.detach({ tabId: ${tab} })`);
  const { text, isError } = await running;
  assert.ok(isError, text);
  assert.match(text, /The connection to the tab ended during this step/);
  assert.doesNotMatch(text, /is not attached/);
  await inWorker(`chrome.debugger.onDetach.dispatch({ tabId: ${tab} }, 'canceled_by_user')`);
  assert.equal(await mcp.run('return 1', { tab }), 1);
});

test('a page that is loaded again while an element is looked up is named as the reason', async () => {
  const mcp = await client();
  const inWorker = await workerOf(b.chrome);
  const tab = await b.open('/reloads');
  await mcp.run('return 1', { tab });
  // The new document knows nothing of what was found in the old one.
  await inWorker(`(() => { const send = chrome.debugger.sendCommand; chrome.debugger.sendCommand = async (...args) => {
    const result = await Reflect.apply(send, chrome.debugger, args);
    if (args[0].tabId !== ${tab} || args[1] !== 'DOM.performSearch') return result;
    chrome.debugger.sendCommand = send;
    const loaded = new Promise((resolve) => chrome.tabs.onUpdated.addListener(function look(id, { status }) { if (id === ${tab} && status === 'complete') { chrome.tabs.onUpdated.removeListener(look); resolve(); } }));
    await chrome.tabs.reload(${tab}); await loaded; return result; }; })()`);
  const { text, isError } = await mcp.call('run', { tab, code: "return await page.inspect('h1')" });
  assert.ok(isError, text);
  assert.match(text, /The page was loaded again or left during this step/);
  assert.match(await mcp.run("return (await page.inspect('h1')).element", { tab }), /h1/);
});

test('the window has its size back although the page is being loaded again', async () => {
  const mcp = await client();
  const inWorker = await workerOf(b.chrome);
  const tab = await b.open('/wide');
  const width = 'await page.evaluate(() => innerWidth)';
  const before = await mcp.run(`return ${width}`, { tab });
  // Nobody can ask a page for its size while it is replaced.
  await inWorker(`(() => { const send = chrome.debugger.sendCommand; globalThis.answer = () => { chrome.debugger.sendCommand = send; };
    chrome.debugger.sendCommand = (...args) => args[2]?.expression?.includes('innerWidth + "x"') ? Promise.reject(new Error('Cannot find context with specified id')) : Reflect.apply(send, chrome.debugger, args); })()`);
  try {
    const code = `await page.setViewportSize({ width: 390, height: 600 }); return ${width}`;
    assert.equal(await mcp.run(code, { tab }), 390);
    assert.equal(await mcp.run(`return ${width}`, { tab }), before);
  } finally {
    await inWorker('answer()');
  }
});
