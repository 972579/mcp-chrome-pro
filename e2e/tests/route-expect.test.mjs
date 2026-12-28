import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from '../lib/setup.mjs';

const seen = [];
const b = useBrowser(12433, {
  '/app': (url, _request, response) =>
    response.end(`<title>App</title><button id=go>Load</button><pre id=o></pre><script>
      go.onclick=async()=>{o.textContent='';try{const r=await fetch('${url.searchParams.get('api') ?? ''}/api/data?x=1',{headers:{authorization:'Bearer s3cret','x-a':'1'}});o.textContent=r.status+' '+await r.text()}catch(e){o.textContent='failed'}}</script>`),
  '/api/data': (_url, request, response) => {
    seen.push(request.headers);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ name: 'Grüße', extra: request.headers['x-b'] }));
  },
  '/page': `<title>The  Page</title><h1 class="big red">Hello   World</h1><ul><li>One<li>Two</ul><input id=i value=v aria-label=Field><button id=b disabled>B</button>
    <script>setTimeout(()=>{b.disabled=false;b.textContent='Ready'},300)</script><p id=gone>x</p><script>setTimeout(()=>gone.remove(),300)</script>`,
});
const load =
  "await page.click('#go'); await expect(page.locator('#o')).not.toBeEmpty(); return await page.textContent('#o')";
const go = async (path, code) => b.mcp.run(code, { tab: await b.open(path) });
const fail = async (path, code) => {
  const { text, isError } = await b.mcp.call('run', { code, tab: await b.open(path) });
  assert.ok(isError, text);
  return text;
};

test('requests are answered, refused and changed by routes', async () => {
  assert.equal(
    await go(
      '/app',
      `await page.route('**/api/data*', (r) => r.fulfill({status: 201, json: {made: 'üp'}})); ${load}`,
    ),
    '201 {"made":"üp"}',
  );
  assert.equal(await go('/app', `await page.route('/api/', (r) => r.abort()); ${load}`), 'failed');
  seen.length = 0;
  const changed = `await page.route(/data/, (r) => r.continue({headers: {...r.request().headers(), 'x-b': '2'}})); ${load}`;
  assert.equal(await go('/app', changed), '200 {"name":"Grüße","extra":"2"}');
  assert.equal(seen[0].authorization, 'Bearer s3cret', 'hidden credentials are sent unchanged');
});

test('the real answer can be fetched and changed', async () => {
  const code = `let status; await page.route('**/api/**', async (route) => { const r = await route.fetch(); status = r.status(); await route.fulfill({response: r, json: {...(await r.json()), extra: 'new'}}); }); ${load.replace('return', 'return status + " " +')}`;
  assert.equal(await go('/app', code), '200 200 {"name":"Grüße","extra":"new"}');
});

test('answers for other origins reach the page', async () => {
  // Nothing listens there, so only the route can answer, the preflight request included.
  const code = `await page.route('**/api/**', (r) => r.fulfill({body: 'cross'})); ${load}`;
  assert.equal(await go('/app?api=http://localhost:9', code), '200 cross');
});

test('the latest route comes first, and routes end with unroute and with the script', async () => {
  const code = `const out = []; const run = async () => { ${load} };
    await page.route('**/api/**', (r) => r.fulfill({body: 'first'})); const second = (r) => r.fulfill({body: 'second'});
    await page.route('**/api/**', second); out.push(await run());
    await page.route((url) => url.pathname === '/other', (r) => r.abort()); await page.route('**/*', (r) => r.fallback()); out.push(await run());
    await page.unroute('**/api/**', second); out.push(await run()); await page.unrouteAll(); out.push(await run()); return out`;
  const real = '200 {"name":"Grüße"}';
  assert.deepEqual(await go('/app', code), ['200 second', '200 second', '200 first', real]);
  await go(
    '/app',
    "await page.route('**/*', () => new Promise(() => {})); await page.click('#go')",
  );
  assert.equal(await go('/app', load), real);
});

test('assertions wait until they hold', async () => {
  await go(
    '/page',
    `await expect(page.locator('#b')).toBeEnabled(); await expect(page.getByRole('button')).toHaveText('Ready');
     await expect(page.locator('#gone')).toHaveCount(0); await expect(page.locator('#gone')).toBeHidden(); await expect(page.locator('#gone')).not.toBeVisible();
     await expect(page.locator('h1')).toHaveText('Hello World'); await expect(page.locator('h1')).toContainText(/world/i); await expect(page.locator('h1')).toHaveClass('big red'); await expect(page.locator('h1')).toContainClass('red');
     await expect(page.locator('li')).toHaveText(['One', 'Two']); await expect(page.locator('li')).not.toHaveCount(3);
     await expect(page.locator('#i')).toHaveValue('v'); await expect(page.locator('#i')).toHaveAttribute('value', 'v'); await expect(page.locator('#i')).toHaveAccessibleName('Field'); await expect(page.locator('#i')).toBeInViewport();
     await expect(page).toHaveTitle('The Page'); await expect(page).toHaveURL('**/page'); await expect(page).not.toHaveURL(/other/);
     expect([1, {a: 2}]).toEqual([1, {a: 2}]); expect('abc').toContain('b'); expect(3).not.toBeGreaterThan(3); let n = 0; await expect.poll(() => ++n).toBe(3);`,
  );
});

test('failed assertions say what was there', async () => {
  assert.match(
    await fail('/page', "await expect(page.locator('h1')).toHaveText('Bye', {timeout: 200})"),
    /expect\(Locator\(h1\)\)\.toHaveText\("Bye"\): timed out after 200ms, received "Hello {3}World" \(script line 1\)/,
  );
  assert.match(
    await fail('/page', "await expect(page.locator('li')).toBeVisible()"),
    /strict mode violation/,
  );
  assert.match(
    await fail('/page', 'expect({a: 1}).toEqual({a: 2})'),
    /expect\(\{"a":1\}\)\.toEqual\(\{"a":2\}\) failed/,
  );
  assert.match(
    await fail('/page', "await expect(page.locator('h1')).toHaveURL('x')"),
    /toHaveURL needs a page or a value/,
  );
});
