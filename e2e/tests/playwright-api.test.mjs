import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from '../lib/setup.mjs';

const b = useBrowser(12432, {
  '/spa':
    '<title>Spa</title><button id=go onclick="history.pushState(0,0,\'/spa/next\')">Go</button>',
  '/idle':
    '<title>Idle</title><p id=n>loading</p><script>setTimeout(async()=>{await fetch("/api/query?q=a");n.textContent="ready"},200)</script>',
  '/busy': '<title>Busy</title><script>setInterval(()=>fetch("/api/ping"),100)</script>',
  '/api/ping': (_u, _q, response) => response.end('ok'),
  '/api/fail': (_u, request) => request.socket.destroy(),
  '/events': `<title>Events</title>
    <button id=ask onclick="o.textContent=confirm('Sure?')">Ask</button>
    <button id=name onclick="o.textContent=prompt('Name?','x')">Name</button>
    <button id=log onclick="console.warn('careful',{a:1});setTimeout(()=>{throw new TypeError('broken')})">Log</button>
    <button id=load onclick="fetch('/api/query?q=z',{method:'POST',body:JSON.stringify({n:5}),headers:{authorization:'Bearer s3cret','x-kind':'k'}})">Load</button>
    <button id=bad onclick="fetch('/api/fail').catch(()=>0)">Bad</button>
    <a id=pop href=/form target=_blank>Pop</a><p id=o></p><script>console.log('old')</script>`,
  '/keys': `<title>Keys</title><input id=i><ul id=l></ul><button id=b>B</button>
    <script>i.onkeydown=e=>l.append(e.key+(e.shiftKey?'+S':'')+' ');b.onclick=e=>b.textContent='shift:'+e.shiftKey</script>`,
});
const go = async (path, code, args = {}) => b.mcp.run(code, { tab: await b.open(path), ...args });
const text = async (path, code) =>
  (await b.mcp.call('run', { code, tab: await b.open(path) })).text;

test('page.url() follows clicks, scripts and the history API', async () => {
  const code = `const seen = []; await page.click('#slow'); seen.push(page.url());
    await page.evaluate(() => { location.hash = 'part' }); seen.push(page.url());
    await page.goto('${b.site.origin}/spa'); await page.click('#go'); seen.push(page.url());
    return seen.map((url) => url.replace('${b.site.origin}', ''))`;
  assert.deepEqual(await go('/link', code), ['/slow', '/slow#part', '/spa/next']);
});

test('networkidle waits for the last request and explains pages that never rest', async () => {
  const goto = `await page.goto('${b.site.origin}/idle', {waitUntil: 'networkidle'}); return await page.textContent('#n')`;
  assert.equal(await go('/form', goto), 'ready');
  const state = `await page.reload(); await page.waitForLoadState('networkidle'); return await page.textContent('#n')`;
  assert.equal(await go('/idle', state), 'ready');
  const busy = await text('/busy', "await page.waitForLoadState('networkidle', {timeout: 900})");
  assert.match(busy, /wait for "networkidle": timed out after \d+ms, .*request/);
});

test('listeners hear about requests and responses', async () => {
  const code = `const seen = []; let body;
    page.on('request', (r) => seen.push(['request', r.method(), r.postDataJSON()?.n, r.headers()['x-kind'], r.headers().authorization]));
    page.on('response', async (r) => { seen.push(['response', r.status(), r.request().method()]); body = (await r.json()).rows.length; });
    page.on('requestfailed', (r) => seen.push(['failed', r.failure().errorText.startsWith('net::')]));
    await page.click('#load'); await expect.poll(() => body).toBe(50);
    await page.click('#bad'); await expect.poll(() => seen.length).toBe(4);
    return seen`;
  assert.deepEqual(await go('/events', code), [
    ['request', 'POST', 5, 'k', '[hidden]'],
    ['response', 200, 'POST'],
    ['request', 'GET', null, null, null],
    ['failed', true],
  ]);
});

test('waitForRequest and waitForEvent accept actions and predicates', async () => {
  const code = `const a = await page.waitForRequest('/api/query', () => page.click('#load'));
    const p = page.waitForRequest((r) => r.method() === 'POST'); await page.click('#load'); const c = await p;
    const [d] = await Promise.all([page.waitForEvent('response', (r) => r.ok()), page.click('#load')]);
    const viaRequest = await page.waitForResponse((r) => r.request().method() === 'POST', () => page.click('#load'));
    return [a.postDataJSON(), c.url().endsWith('q=z'), (await d.json()).rows[0], viaRequest.json().rows.length]`;
  assert.deepEqual(await go('/events', code), [{ n: 5 }, true, 'z-0', 50]);
  assert.match(
    await text('/events', "await page.waitForEvent('request', {timeout: 200})"),
    /waitForEvent\("request"\): no such event within 200ms \(script line 1\)/,
  );
});

test('listeners decide about dialogs, and undecided ones do not block the page', async () => {
  const code = `const seen = []; const out = () => page.textContent('#o');
    page.once('dialog', async (d) => { seen.push(d.type(), d.message()); await d.accept(); });
    await page.click('#ask'); seen.push(await out());
    page.once('dialog', (d) => d.accept(d.defaultValue() + 'yz')); await page.click('#name'); seen.push(await out());
    page.on('dialog', (d) => seen.push('only looked')); await page.click('#ask'); seen.push(await out());
    page.removeAllListeners('dialog');
    const waiting = page.waitForEvent('dialog'); const click = page.click('#ask'); await (await waiting).accept(); await click; seen.push(await out());
    return seen`;
  assert.deepEqual(await go('/events', code), [
    'confirm',
    'Sure?',
    'true',
    'xyz',
    'only looked',
    'false',
    'true',
  ]);
});

test('listeners hear new console messages and errors, and page.console still has all', async () => {
  const code = `const seen = []; page.on('console', (m) => seen.push(m.type() + ':' + m.text())); page.on('pageerror', (e) => seen.push(e.name + ':' + e.message));
    await page.click('#log'); await expect.poll(() => seen.length).toBe(2);
    const all = (await page.console()).map((m) => m.text.split('\\n')[0]);
    await page.click('#log'); await expect.poll(() => seen.length).toBe(4);
    return [seen.slice(0, 2), all]`;
  const [seen, all] = await go('/events', code);
  assert.deepEqual(seen, ['warning:careful {a: 1}', 'TypeError:broken']);
  assert.ok(all.includes('old') && all.some((line) => line.includes('broken')), String(all));
});

test('popups arrive as pages', async () => {
  const code = `const p = page.waitForEvent('popup'); await page.click('#pop'); const first = await p; const title = await first.title(); await first.close();
    let second; page.on('popup', (q) => { second = q }); await page.click('#pop'); await expect.poll(() => !!second).toBe(true);
    await second.fill('#i0', 'typed'); const value = await second.inputValue('#i0'); await second.close(); return [title, value]`;
  assert.deepEqual(await go('/events', code), ['Form', 'typed']);
});

test('a listener that fails is reported, an unknown event explains itself', async () => {
  const failing =
    "page.on('request', () => { throw new Error('oops') }); await page.click('#load'); await page.waitForTimeout(100)";
  assert.match(await text('/events', failing), /Error in the listener for "request": oops/);
  assert.match(
    await text('/events', "page.on('load', () => {})"),
    /event "load" is not available\. Use one of: request, .*waitForLoadState/,
  );
});

test('held keys apply to keys and clicks, and are released at the end', async () => {
  const code = `await page.focus('#i'); await page.keyboard.down('Shift'); await page.keyboard.press('a'); await page.keyboard.press('1'); await page.click('#b');
    const held = await page.textContent('#b'); await page.keyboard.up('Shift'); await page.focus('#i'); await page.keyboard.press('b');
    const value = await page.inputValue('#i'); await page.locator('#i').selectText(); await page.keyboard.press('x'); await page.keyboard.down('Shift');
    return [held, value, await page.inputValue('#i')]`;
  assert.deepEqual(await go('/keys', code), ['shift:true', 'A!b', 'x']);
  assert.equal(
    await go('/keys', "await page.click('#b'); return await page.textContent('#b')"),
    'shift:false',
  );
});

test('missing Playwright methods say what to use instead', async () => {
  assert.match(
    await text('/form', 'await page.context().cookies()'),
    /page\.context is not available here\. Use tabs\.list/,
  );
  assert.match(
    await text('/form', "await page.locator('#i0').tap()"),
    /locator\.tap is not available here\. Use click\(\)/,
  );
  assert.match(
    await text('/form', 'await page.foo()'),
    /page\.foo is not a function.*page\.help\(\) lists/,
  );
});

test('scripts may use the names of the parameters for their own variables', async () => {
  const code = `state.count = (state.count ?? 0) + 1; return state.count`;
  assert.equal(await go('/spa', code), 1);
  assert.equal(await go('/spa', "let state = ''; const tabs = 2; state += tabs; return state"), 2);
  assert.equal(await go('/spa', code), 2, 'the kept state is untouched');
  assert.equal(await go('/spa', 'return 7 // the end'), 7);
  assert.match(
    await text('/spa', "const page = 1;\nthrow new Error('second')"),
    /second \(script line 2\)/,
  );
  assert.match(await text('/spa', "throw new Error('first')"), /first \(script line 1\)/);
  assert.match(await text('/spa', 'return 1 }'), /SyntaxError/);
});

test('what only exists in the page is an error that says where to use it', async () => {
  const tab = await b.open('/keys');
  const run = async (code) => (await b.mcp.call('run', { tab, code })).text.split('\n').at(-1);
  for (const [name, code] of [
    ['document', "return document.querySelector('h1').textContent"],
    ['window', 'return 1 + window.innerWidth'],
    ['localStorage', "localStorage.setItem('a', 'b')"],
    ['getComputedStyle', "return getComputedStyle(await page.locator('body')).color"],
  ])
    assert.match(
      await run(code),
      new RegExp(
        `^Error: ReferenceError: ${name} is not defined\\. .*not run in the page.*page\\.evaluate\\(fn\\).*\\(script line 1\\)$`,
      ),
    );
  // The sandbox has an address of its own, which must not be taken for that of the page.
  for (const code of [
    'return location.href',
    'return self.location.pathname',
    "location = '/other'",
    "location.href = '/other'",
  ])
    assert.match(
      await run(code),
      /^Error: ReferenceError: location is not defined\. .*page\.url\(\).*page\.goto\(url\).* \(script line 1\)$/,
      code,
    );
  // In the page all of them work, and names of the script's own are left alone.
  const code = `const location = 'Berlin'; const seen = []; for (const document of ['a']) seen.push(document);
    return [location, ...seen, await page.evaluate(() => location.pathname + typeof document + typeof window)]`;
  assert.deepEqual(await b.mcp.run(code, { tab }), ['Berlin', 'a', '/keysobjectobject']);
  // A mistake in a name, and errors in the page, have nothing to do with it.
  assert.equal(
    await run('return orders'),
    'Error: ReferenceError: orders is not defined (script line 1)',
  );
  assert.doesNotMatch(await run('return page.evaluate(() => $.ajax)'), /not run in the page/);
});
