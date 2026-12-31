import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countCalls } from '../lib/counters.mjs';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';

const search = `<title>Search</title><input id=q placeholder="Order number"><button id=go>Search orders</button><button id=bad>Fail</button><button id=cut>Cut</button><button id=pair>Pair</button><table id=t></table>
  <script>const load=async(u,o)=>{t.innerHTML='';const r=await fetch(u,o);const d=await r.json();setTimeout(()=>t.innerHTML=d.rows.map(x=>'<tr><td>'+x+'</td></tr>').join(''),0)};
  const ms=new URLSearchParams(location.search).get('ms')??50;
  go.onclick=()=>{fetch('/api/log');load('/api/search?ms='+ms,{method:'POST',body:q.value})};bad.onclick=()=>fetch('/api/search?status=500');cut.onclick=()=>fetch('/api/cut').catch(()=>{});
  pair.onclick=()=>{load('/api/search?n=1&ms=0');load('/api/search?n=2&ms=30')}</script>`;
/** Answer with a redirect, or with JSON. */
const redirect = (status, location) => (_url, _request, response) =>
  response.writeHead(status, { location }).end();
const json = (data) => (_url, _request, response) => {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(data));
};
const b = useBrowser(12415, {
  '/search': search,
  // A form whose session has ended: what it sends is not saved, and the browser shows a login page.
  '/form':
    '<title>Form</title><form method=post action=/form-save><button id=save>Save</button></form>',
  '/form-save': redirect(303, '/signin'),
  '/signin': '<title>Sign in</title><p>Please sign in</p>',
  '/api/save': redirect(303, '/api/review'),
  '/api/review': json({ saved: false }),
  // The address with a slash at the end is the same thing for whoever waits for it.
  '/api/moved': redirect(307, '/api/moved/'),
  '/api/moved/': json({ saved: true }),
  // What these lead to takes long, or never comes.
  '/api/save-slow': redirect(303, '/api/slow'),
  '/api/slow': (_url, _request, response) => setTimeout(() => response.end('late'), 1500),
  '/api/save-cut': redirect(303, '/api/cut'),
  // A page whose API is on another site, so the browser asks for permission before it sends anything.
  '/elsewhere': (url, _request, response) =>
    response.end(
      `<title>Elsewhere</title><button id=go onclick="fetch('http://localhost:${url.searchParams.get('port')}/api/submit',{method:'POST',headers:{'x-key':'1'},body:'{}'})">Submit</button>`,
    ),
  '/api/submit': (_url, request, response) => {
    response.setHeader('access-control-allow-origin', '*');
    response.setHeader('access-control-allow-headers', '*');
    if (request.method === 'OPTIONS') return response.writeHead(204).end();
    setTimeout(() => response.end('{"saved":true}'), 200);
  },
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

test('a redirect answers its own request, and what it leads to is not taken for that', async () => {
  const describe = '[r.method(), r.status(), r.ok(), new URL(r.url()).pathname, r.text()]';
  const form = `const r = await page.waitForResponse('/form-save', () => page.click('#save')); await page.waitForURL('**/signin'); return ${describe}`;
  assert.deepEqual(await go(form, '/form'), ['POST', 303, false, '/form-save', '']);
  const post = (match, path) =>
    go(
      `const r = await page.waitForResponse(${match}, () => page.evaluate(() => fetch('${path}', { method: 'POST', body: 'x' }).then(() => 0)), { timeout: 2000 }); return ${describe}`,
    );
  const saved = ['POST', 303, false, '/api/save', ''];
  const review = ['GET', 200, true, '/api/review', '{"saved":false}'];
  assert.deepEqual(await post("'/api/save'", '/api/save'), saved);
  assert.deepEqual(await post("'/api/review'", '/api/save'), review);
  assert.deepEqual(await post("(r) => r.url().endsWith('/api/save')", '/api/save'), saved);
  assert.deepEqual(await post("(r) => r.url().includes('/api/')", '/api/save'), review);
  // Where both addresses match, the data is what a script waits for.
  const moved = ['POST', 200, true, '/api/moved/', '{"saved":true}'];
  assert.deepEqual(await post("'/api/moved'", '/api/moved'), moved);
  assert.deepEqual(await post("(r) => r.url().includes('/moved')", '/api/moved'), moved);
});

test('a predicate gets a redirect also when what it leads to is slow or fails', async () => {
  const post = (predicate, path) =>
    `const r = await page.waitForResponse((r) => ${predicate}, () => page.evaluate(() => { fetch('${path}', { method: 'POST', body: 'x' }).catch(() => 0); }), { timeout: 500 });
      return [r.method(), r.status(), new URL(r.url()).pathname, r.text()]`;
  for (const path of ['/api/save-slow', '/api/save-cut']) {
    const answer = await go(post(`r.url().endsWith('${path}')`, path));
    assert.deepEqual(answer, ['POST', 303, path, '']);
  }
  // Whoever names an address wants the data from there, and is told that it has not come.
  const { text: data } = await fail(
    `await page.waitForResponse('/s', () => page.evaluate(() => { fetch('/api/save-slow', { method: 'POST' }); }), { timeout: 500 })`,
    '/search',
  );
  assert.match(
    data,
    /no matching response within 500ms\. Not answered yet:\n {2}GET .*\/api\/slow/,
  );
  // Nothing that came is what this one waits for, and one request is still under way.
  const { text: slow } = await fail(
    post("r.url().includes('/nothing')", '/api/save-slow'),
    '/search',
  );
  assert.match(slow, /no further matching response within 500ms/);
  assert.match(slow, /Not answered yet:\n {2}GET http:\S+\/api\/slow/);
  assert.doesNotMatch(slow, /sent no data requests/);
  const { text: cut } = await fail(
    post("r.url().endsWith('/api/cut')", '/api/save-cut'),
    '/search',
  );
  assert.match(cut, /GET http:\S+\/api\/cut failed: net::/);
});

test('a wait is not over because some other request has failed', async () => {
  /** Wait for a response while the page runs some code. */
  const wait = (match, code, timeout = 2000) =>
    `const r = await page.waitForResponse(${match}, () => page.evaluate(() => { ${code} }), { timeout: ${timeout} }); return r.json().n`;
  const fails = "fetch('/api/cut').catch(() => 0);";
  const answers = "setTimeout(() => fetch('/api/search?n=1'), 100);";
  assert.equal(await go(wait("(r) => r.url().includes('/search')", fails + answers)), 1);
  // One that looks into the data finds none in what has failed.
  assert.equal(await go(wait("(r) => r.json().n === '1'", fails + answers)), 1);
  // The one that is waited for ends the wait at once.
  const { text, ms } = await fail(wait("(r) => r.url().endsWith('/api/cut')", fails), '/search');
  assert.match(text, /waitForResponse: GET http:\S+\/api\/cut failed: net::/);
  assert.ok(ms < 1500, `${ms} ms`);
  const { text: late } = await fail(
    wait("(r) => r.url().includes('/nothing')", fails, 400),
    '/search',
  );
  assert.match(late, /matching response within 400ms\. Failed:\n {2}GET http:\S+\/api\/cut: net::/);
});

test('a request that the page has cancelled makes room for the next one', async () => {
  // Like a search box that asks again with every key and gives the earlier request up.
  const typing = `const one = new AbortController();
    fetch('/api/search?n=1&ms=1000', { signal: one.signal }).catch(() => 0);
    setTimeout(() => { one.abort(); fetch('/api/search?n=2'); }, 100);`;
  for (const match of ["'/api/search'", "(r) => r.url().includes('/api/search')"]) {
    const code = `const r = await page.waitForResponse(${match}, () => page.evaluate(() => { ${typing} })); return r.json().n`;
    assert.equal(await go(code), 2, match);
  }
  const { text } = await fail(
    `await page.waitForResponse('n=1', () => page.evaluate(() => { ${typing} }), { timeout: 400 })`,
    '/search',
  );
  assert.match(text, /Cancelled by the page:\n {2}GET http:\S+\/api\/search\?n=1/);
});

test('a recording has every step of a redirect', async () => {
  const record = (options) =>
    go(`await page.network.start(${options}); await page.evaluate(() => fetch('/api/save', { method: 'POST', body: 'x' }).then((r) => r.text()));
      return (await page.network.stop({ bodies: true })).map((r) => [r.method, r.status, new URL(r.url).pathname, r.body ?? null, r.pending ?? false, typeof r.ms])`);
  const saved = ['POST', 303, '/api/save', null, false, 'number'];
  const review = ['GET', 200, '/api/review', '{"saved":false}', false, 'number'];
  assert.deepEqual(await record("{ url: '/api/' }"), [saved, review]);
  assert.deepEqual(await record("{ url: '/api/save' }"), [saved]);
  assert.deepEqual(await record("{ url: '/api/review' }"), [review]);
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

test('the permission that a browser asks another site for is not the response', async () => {
  const path = `/elsewhere?port=${b.site.port}`;
  const describe = 'return [r.request().method(), r.status(), await r.text()]';
  const answer = ['POST', 200, '{"saved":true}'];
  for (const match of ["'/api/submit'", '/submit$/', "'**/api/submit'"]) {
    const code = `const r = await page.waitForResponse(${match}, () => page.click('#go')); ${describe}`;
    assert.deepEqual(await go(code, path), answer, match);
  }
  // Listeners see only what the page itself has sent, as in Playwright.
  const listen = `const seen = []; for (const name of ['request', 'response', 'requestfinished'])
      page.on(name, (e) => seen.push(name + ' ' + (e.request?.() ?? e).method()));
    await page.waitForResponse('/api/submit', () => page.click('#go')); await page.waitForTimeout(100); return seen.sort()`;
  const events = ['request POST', 'requestfinished POST', 'response POST'];
  assert.deepEqual(await go(listen, path), events);
  const wait = `const r = await page.waitForRequest('/api/submit', () => page.click('#go')); return [r.method(), r.postData()]`;
  assert.deepEqual(await go(wait, path), ['POST', '{}']);
});

test('fixed waits are pointed out once, short ones are not', async () => {
  const tab = await b.open('/search');
  // Sessions of their own, because each one gets the note only once.
  const [one, two] = await Promise.all([1, 2].map(() => new McpClient(b.port).connect()));
  const wait = async (mcp, ms) =>
    (await mcp.call('run', { tab, code: `await page.waitForTimeout(${ms}); return 1` })).text;
  const note =
    /1\.2s went into waitForTimeout\. page\.waitForResponse.*page\.waitForFunction\(fn, arg, \{timeout: ms\}\)/;
  assert.doesNotMatch(await wait(one, 100), /Note/);
  assert.match(await wait(one, 1200), note);
  assert.doesNotMatch(await wait(one, 1200), /Note/);
  assert.match(await wait(two, 1200), note);
});

test('the note about repeated scripts leaves the value readable for programs', async () => {
  const tab = await b.open('/search');
  // A session of its own, because each one gets the note only once.
  const mcp = await new McpClient(b.port).connect();
  const helper = `const read = async () => [await page.title(), ${'1, '.repeat(200)}2];`;
  await mcp.call('run', { tab, code: `${helper} return 1` });
  const { text } = await mcp.call('run', { tab, code: `${helper} return {rows: [1, 2]}` });
  assert.match(text, /^Note: the first \d+ characters of this script/m);
  // Programs that call the tool take what follows the first "=> ".
  assert.deepEqual(JSON.parse(text.slice(text.indexOf('=> ') + 3)), { rows: [1, 2] });

  // The way that the note shows works.
  const [, example] = /`state` keeps functions, too: (.*), then await/.exec(text);
  const kept = example.replace('…', 'return page.title();');
  assert.notEqual(kept, example);
  await mcp.run(kept, { tab });
  assert.equal(await mcp.run('return await state.read(page)', { tab }), 'Search');
  await mcp.close();
});

test('waitForFunction does what the note about fixed waits says', async () => {
  const wait = (timeout) =>
    `await page.fill('#q', 'x'); await page.click('#go');
     return await page.waitForFunction((n) => t.rows.length > n && [...t.rows].map((r) => r.innerText), 0, {timeout: ${timeout}})`;
  const tab = await b.open('/search?ms=1200');
  const { text, isError } = await b.mcp.call('run', { tab, code: wait(8000) });
  assert.equal(isError, false, text);
  assert.match(text, /=> \["x-0","x-1",/);
  assert.doesNotMatch(text, /Note/);
  assert.match((await fail(wait(300), '/search?ms=3000')).text, /did not become true in time/);
});

test('stopping the recorder early marks unfinished requests', async () => {
  const code =
    "await page.network.start({url:'search'}); await page.click('#go'); return await page.network.stop({bodies:true})";
  const [request] = await go(code, '/search?ms=1500');
  assert.equal(request.pending, true);
  assert.equal(request.body, undefined);
});
