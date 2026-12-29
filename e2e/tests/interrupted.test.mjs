/** Scripts and calls that lose the page: the user ends the debugging, or the page stops answering. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from '../lib/setup.mjs';
import { workerOf } from '../lib/worker.mjs';

const page = (title, body = '') => `<!doctype html><title>${title}</title>${body}`;
const b = useBrowser(12451, {
  '/plain': page('Plain', '<h1>Plain</h1><input id=text>'),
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

test('"Cancel" on the debugging bar stops the script, and it does not connect again', async () => {
  const inWorker = await workerOf(b.chrome);
  const tab = await b.open('/plain');
  const started = Date.now();
  const running = b.mcp.call('run', {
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
  assert.deepEqual(await inWorker(attached), []);
  // The next call may connect, because somebody has decided to go on.
  assert.equal(await b.mcp.run("return await page.textContent('h1')", { tab }), 'Plain');
  assert.deepEqual(await inWorker(attached), [tab]);
});

test('a recording says that it was cut off', async () => {
  const inWorker = await workerOf(b.chrome);
  const tab = await b.open('/requests');
  await b.mcp.run('await page.network.start(); await page.waitForTimeout(300)', { tab });
  await inWorker(cancel(tab));
  await wait(300);
  assert.ok(!(await inWorker(attached)).includes(tab));
  const { text } = await b.mcp.call('run', { tab, code: 'return await page.network.stop()' });
  assert.match(text, /Note: the recording ended when the user pressed "Cancel"/);
  assert.match(text, /\/ping/);
});

test('a screenshot of a page that hangs is an error soon and lets go of the tab', async () => {
  const inWorker = await workerOf(b.chrome);
  const tab = await b.open('/plain');
  await b.mcp.run(
    'await page.evaluate(() => void setTimeout(() => { const end = Date.now() + 22000; while (Date.now() < end); }, 50)); await page.waitForTimeout(200)',
    { tab },
  );
  const started = Date.now();
  const { text, isError } = await b.mcp.call('screenshot', { tab });
  assert.ok(isError);
  assert.match(text, /the page does not answer/);
  assert.ok(Date.now() - started < 13_000, `${Date.now() - started} ms`);
  await wait(10_500);
  assert.ok(!(await inWorker(attached)).includes(tab));
});

test('another colour scheme lasts until the script ends', async () => {
  const tab = await b.open('/media');
  const dark = "matchMedia('(prefers-color-scheme: dark)').matches";
  const before = await b.mcp.run(`return await page.evaluate(() => ${dark})`, { tab });
  const code = `await page.emulateMedia({ colorScheme: '${before ? 'light' : 'dark'}' }); return await page.evaluate(() => ${dark})`;
  assert.equal(await b.mcp.run(code, { tab }), !before);
  assert.equal(await b.mcp.run(`return await page.evaluate(() => ${dark})`, { tab }), before);
});

test('styles are tried out although they cannot be explained', async () => {
  const inWorker = await workerOf(b.chrome);
  const tab = await b.open('/other');
  await inWorker(`(() => { const send = chrome.debugger.sendCommand; globalThis.restore = () => { chrome.debugger.sendCommand = send; };
    chrome.debugger.sendCommand = (...args) => args[1] === 'CSS.enable' ? Promise.reject(new Error('Not now')) : Reflect.apply(send, chrome.debugger, args); })()`);
  const left = "return await page.evaluate(() => document.querySelector('.a').getAttributeNames())";
  try {
    const { text, isError } = await b.mcp.call('run', {
      tab,
      code: "return await page.css.preview('.a', { color: 'blue', opacity: 0.5 })",
    });
    assert.equal(isError, false, text);
    assert.match(text, /opacity: 1 → 0\.5/);
    assert.match(text, /color: did not change, which could not be explained: Not now/);
    assert.deepEqual(await b.mcp.run(left, { tab }), ['class']);
    const inspected = await b.mcp.call('run', { tab, code: "return await page.inspect('.a')" });
    assert.match(inspected.text, /Error: Not now/);
    assert.deepEqual(await b.mcp.run(left, { tab }), ['class']);
  } finally {
    await inWorker('restore()');
  }
});
