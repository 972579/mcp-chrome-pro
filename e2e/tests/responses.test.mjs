import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countCalls } from '../lib/counters.mjs';
import { useBrowser } from '../lib/setup.mjs';

const search = `<title>Search</title><input id=q placeholder="Order number"><button id=go>Search orders</button><button id=bad>Fail</button><button id=cut>Cut</button><button id=pair>Pair</button><table id=t></table>
  <script>const load=async(u,o)=>{t.innerHTML='';const r=await fetch(u,o);const d=await r.json();setTimeout(()=>t.innerHTML=d.rows.map(x=>'<tr><td>'+x+'</td></tr>').join(''),0)};
  const ms=new URLSearchParams(location.search).get('ms')??50;
  go.onclick=()=>{fetch('/api/log');load('/api/search?ms='+ms,{method:'POST',body:q.value})};bad.onclick=()=>fetch('/api/search?status=500');cut.onclick=()=>fetch('/api/cut').catch(()=>{});
  pair.onclick=()=>{load('/api/search?n=1&ms=0');load('/api/search?n=2&ms=30')}</script>`;
const b = useBrowser(12415, {
  '/search': search,
  '/api/log': (_u, _q, res) => res.end('ok'),
  '/api/cut': (_u, req) => req.socket.destroy(),
  '/api/search': (url, request, response) => {
    let body = '';
    request.on('data', (d) => (body += d));
    request.on('end', () => {
      const send = () => {
        response.statusCode = Number(url.searchParams.get('status') ?? 200);
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            n: url.searchParams.get('n'),
            q: body,
            rows: Array.from({ length: 50 }, (_, i) => `${body}-${i}`),
          }),
        );
      };
      const ms = Number(url.searchParams.get('ms') ?? 0);
      if (ms) setTimeout(send, ms);
      else send();
    });
  },
});
const go = (code, path = '/search') => b.open(path).then((tab) => b.mcp.run(code, { tab }));
const fail = async (code, path) => {
  const started = Date.now();
  const { text, isError } = await b.mcp.call('run', { code, tab: await b.open(path) });
  assert.ok(isError, text);
  return { text, ms: Date.now() - started };
};

test('waitForResponse runs an action and returns the data', async () => {
  const code = `await page.fill('#q','A7'); const r = await page.waitForResponse('/api/search', () => page.click('#go'));
    const d = await r.json(); return [r.status(), r.ok(), r.method(), d.q, d.rows.length, r.url().includes('/api/search')]`;
  assert.deepEqual(await go(code), [200, true, 'POST', 'A7', 50, true]);
});

test("Playwright's own forms work", async () => {
  const code = `await page.fill('#q','x'); const p = page.waitForResponse('**/api/search*'); await page.click('#go'); const a = (await p).json().q;
    const [r] = await Promise.all([page.waitForResponse(/search/), page.click('#go')]); return [a, r.json().rows.length]`;
  assert.deepEqual(await go(code), ['x', 50]);
});

test('instant responses are never missed', async () => {
  const code = `const got = []; for (let i = 0; i < 25; i++) { await page.fill('#q', 'n' + i); const p = page.waitForResponse('/api/search', {timeout: 2000}); await page.click('#go'); got.push((await p).json().q); }
    return got.every((q, i) => q === 'n' + i) && got.length`;
  assert.equal(await go(code, '/search?ms=0'), 25);
});

test('waits share the network events, and nobody reads a response twice or in vain', async () => {
  const tab = await b.open('/search?ms=0');
  const count = await countCalls(b.chrome);
  const go = "page.waitForResponse('/api/search', () => page.click('#go'))";
  const one = await count(() => b.mcp.run(`for (let i = 0; i < 5; i++) await ${go}`, { tab }));
  assert.equal(one.counts['Network.getResponseBody'], 5, 'a finished wait goes on reading');
  assert.equal(one.counts['Network.enable'], 1);
  const both = `const waits = [page.waitForResponse('/api/search'), page.waitForResponse(/search/)];
    await page.fill('#q', 'same'); await page.click('#go');
    return (await Promise.all(waits)).map((r) => r.json().q)`;
  const two = await count(() => b.mcp.run(both, { tab }));
  assert.deepEqual(two.value, ['same', 'same']);
  assert.equal(two.counts['Network.getResponseBody'], 1);
});

test('a predicate chooses among several responses', async () => {
  const code =
    "const r = await page.waitForResponse((r) => r.url().includes('search') && r.json().n === '2', () => page.click('#pair')); return r.json().n";
  assert.equal(await go(code), 2);
});

test('a predicate that turns down one response after another does not wait for ever', async () => {
  const code = `await page.evaluate(() => void setInterval(() => fetch('/api/search?n=1'), 60));
    await page.waitForResponse((r) => r.json().n === '2', { timeout: 600 })`;
  const { text, ms } = await fail(code, '/search?busy');
  assert.match(text, /no further matching response within 600ms/);
  assert.ok(ms < 2500, `${ms} ms`);
});

test('a predicate that takes long does not make the wait longer', async () => {
  // The answer that fits is asked for when the time is already up.
  const code = `const started = Date.now();
    await page.evaluate(() => { fetch('/api/search?n=1&ms=0'); setTimeout(() => fetch('/api/search?n=2&ms=0'), 250); });
    const wait = page.waitForResponse(async (r) => {
      if (r.json().n === '2') return true;
      await page.waitForTimeout(400);
      return false;
    }, () => page.evaluate(() => fetch('/api/search?n=1&ms=0').then(() => 0)), { timeout: 150 });
    const error = await wait.then(() => 'accepted', (error) => error.message);
    return [error, Date.now() - started]`;
  const [error, ms] = await go(code);
  assert.match(error, /the predicate did not decide about .*n=1.* within 150ms/);
  assert.ok(ms < 380, `${ms} ms`);
});

test('returning the response shows its data', async () => {
  const value = await go(
    "return await page.waitForResponse('/api/search', () => page.click('#go'))",
  );
  assert.equal(value.status, 200);
  assert.equal(value.body.rows.length, 50);
});

test('error statuses are returned, broken connections are errors', async () => {
  assert.deepEqual(
    await go(
      "const r = await page.waitForResponse('/api/search', () => page.click('#bad')); return [r.status(), r.ok()]",
    ),
    [500, false],
  );
  assert.match(
    (await fail("await page.waitForResponse('/api/cut', () => page.click('#cut'))", '/search'))
      .text,
    /GET .*\/api\/cut failed: net::ERR_/,
  );
});

test('a wait without a match lists the requests that were sent', async () => {
  const { text } = await fail(
    "await page.waitForResponse('/api/nothing', () => page.click('#go'), {timeout: 400})",
    '/search',
  );
  assert.match(
    text,
    /no matching response within 400ms\. Other requests meanwhile:\n.*GET .*\/api\/log\n.*POST .*\/api\/search/,
  );
});

test('a failing action is reported once, and later scripts are not affected', async () => {
  const { text } = await fail(
    "await page.waitForResponse('/api/search', () => page.click('#none', {timeout: 100}))",
    '/search',
  );
  assert.match(text, /click "#none"/);
  assert.equal(
    await go(
      "return (await page.waitForResponse('/api/search', () => page.click('#go'))).status()",
    ),
    200,
  );
});

test('fixed waits are pointed out, short ones are not', async () => {
  const tab = await b.open('/search');
  assert.match(
    (await b.mcp.call('run', { tab, code: 'await page.waitForTimeout(1200); return 1' })).text,
    /1\.2s went into waitForTimeout\. page\.waitForResponse/,
  );
  assert.doesNotMatch(
    (await b.mcp.call('run', { tab, code: 'await page.waitForTimeout(100); return 1' })).text,
    /Note/,
  );
});

test('stopping the recorder early marks unfinished requests', async () => {
  const code =
    "await page.network.start({url:'search'}); await page.click('#go'); return await page.network.stop({bodies:true})";
  const [request] = await go(code, '/search?ms=1500');
  assert.equal(request.pending, true);
  assert.equal(request.body, undefined);
});
