import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from '../lib/setup.mjs';

const b = useBrowser(12416, {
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
  '/buttons': `<title>Buttons</title><button id=save-draft>保存草稿</button><button>提交审核</button><input placeholder="客户名称"><a href="#">导出报表</a><div style="display:none"><button>保存草稿2</button></div>`,
  '/slow-data': `<title>Slow data</title><p>loading</p><script>fetch('/api/search?ms=2800').then(r=>r.json()).then(()=>document.body.insertAdjacentHTML('beforeend','<button onclick="this.textContent=\\'done\\'">Late button</button>'))</script>`,
  '/dialog': `<title>Dialog</title><nav>${Array.from({ length: 40 }, (_, i) => `<a href="#">查询 ${i}</a>`).join('')}</nav><button>查询</button>
    <div role=dialog aria-label="选择仓库" id=pick><input placeholder="仓库名"><button aria-label="Icon: Search">🔍</button><button>重置</button></div>`,
  '/framed': '<title>Framed</title><h1>Outer</h1><iframe src="/buttons"></iframe>',
});
const go = (code, path) => b.open(path).then((tab) => b.mcp.run(code, { tab }));
const fail = async (code, path) => {
  const started = Date.now();
  const { text, isError } = await b.mcp.call('run', { code, tab: await b.open(path) });
  assert.ok(isError, text);
  return { text, ms: Date.now() - started };
};

test('a missing element fails early on an idle page and similar ones are listed', async () => {
  const { text, ms } = await fail(
    "await page.getByRole('button', { name: '保存' , exact: true }).click()",
    '/buttons',
  );
  assert.ok(ms > 1900, `${ms}ms`);
  assert.match(text, /no element matches, and the page has been idle for 2s/);
  assert.match(text, /Similar elements:\n\s+getByRole\('button', \{ name: '保存草稿' \}\)/);
  assert.doesNotMatch(text, /保存草稿2|导出/);
  assert.match((await fail("await page.click('#saveDraft')", '/buttons')).text, /保存草稿/);
  assert.match(
    (
      await fail(
        "await page.getByPlaceholder('客户名').first().click(); await page.fill('#customer-name-x', '1', {timeout:100})",
        '/buttons',
      )
    ).text,
    /timed out after 100ms, no element matches/,
  );
});

test('the hint stays in the part of the page that was meant', async () => {
  const { text } = await fail(
    "await page.fill('[placeholder]', 'A'); await page.getByRole('dialog', { name: '选择仓库' }).getByRole('button', { name: '查询' }).click()",
    '/dialog',
  );
  assert.match(text, /What is in div#pick instead:\n/);
  assert.match(text, /getByRole\('button', \{ name: 'Icon: Search' \}\)/);
  assert.match(text, /getByRole\('button', \{ name: '重置' \}\)/);
  assert.doesNotMatch(text, /查询 \d/);
  assert.match(
    text,
    /\nDone before the error, so do not simply repeat it: fill "\[placeholder\]"\n/,
  );
});

test('elements that wait for slow data are still found', async () => {
  const code =
    "await page.reload({waitUntil:'domcontentloaded'}); await page.click('button'); return await page.textContent('button')";
  assert.equal(await go(code, '/slow-data'), 'done');
});

test('an explicit timeout is respected', async () => {
  const { ms } = await fail("await page.click('#none', {timeout: 3200})", '/buttons');
  assert.ok(ms >= 3200, `${ms}ms`);
});

test('elements inside an iframe are pointed out', async () => {
  const { text } = await fail("await page.click('#save-draft')", '/framed');
  assert.match(text, /inside an iframe: page\.frameLocator\('iframe\[src\*="\/buttons"\]'\)/);
});
