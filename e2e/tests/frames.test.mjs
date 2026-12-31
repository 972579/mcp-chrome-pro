import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { countCalls } from '../lib/counters.mjs';
import { useBrowser } from '../lib/setup.mjs';

const inner = (name) =>
  `<title>${name}</title><label>Name <input id=n></label><button onclick="o.textContent='${name}:'+n.value">Send</button><p id=o></p>`;
const b = useBrowser(12413, {
  '/inner-a': inner('A'),
  '/inner-b': inner('B'),
  '/single':
    '<title>Single</title><h1>Outer</h1><iframe id=one src="/inner-a" style="border:7px solid;padding:3px;margin:40px"></iframe>',
  '/siblings':
    '<title>Siblings</title><iframe id=a src="/inner-a"></iframe><iframe id=b src="/inner-b"></iframe>',
  // 127.0.0.1 and localhost are different sites, so this frame lives in another process.
  '/cross': (url, _q, res) =>
    res.end(
      `<title>Cross</title><div style="height:1500px"></div><iframe id=x src="http://localhost:${url.searchParams.get('port')}/inner-b" style="margin:30px"></iframe>`,
    ),
  '/shadow':
    '<title>Shadow</title><div id=h></div><input type=file id=f><script>window.mark="inside";h.attachShadow({mode:"open"}).innerHTML="<i class=s>a</i><i class=s>b</i>"</script>',
  '/with-shadow': (url, _q, res) =>
    res.end(
      `<title>With shadow</title><script>window.mark="outside"</script><iframe name=same src="/shadow"></iframe><iframe name=other src="http://localhost:${url.searchParams.get('port')}/shadow"></iframe>`,
    ),
  // Taller than the window, once in the page and once in a box that scrolls.
  '/high': (url, _q, res) =>
    res.end(
      `<title>High</title><style>iframe{width:500px;height:3000px;border:9px solid}</style><div style="height:300px"></div><iframe id=page src="http://localhost:${url.searchParams.get('port')}/high-inner"></iframe><div style="height:300px;overflow:auto"><iframe id=box src="/high-inner"></iframe></div>`,
    ),
  '/high-inner': `<title>High inner</title><style>button{position:absolute}</style><script>window.log=[]</script>${[40, 1500, 2900].map((top) => `<button style="top:${top}px" onclick="log.push(${top})">At ${top}</button>`).join('')}`,
  '/leaving': (url, _q, res) =>
    res.end(
      `<title>Leaving</title><iframe id=other src="http://localhost:${url.searchParams.get('port')}/leaves"></iframe><iframe id=same src="/leaves"></iframe><script>onmessage=(e)=>document.getElementById(e.data)?.remove()</script>`,
    ),
  '/leaves': '<title>Leaves</title><p>Here</p>',
  '/many': `<title>Many</title>${Array.from({ length: 16 }, (_, i) => `<iframe src="/number?${i}" width=120 height=50></iframe>`).join('')}`,
  '/number': (url, _q, res) =>
    res.end(
      `<title>Number</title><button onclick="this.textContent='Clicked ${url.search.slice(1)}'">Button ${url.search.slice(1)}</button>`,
    ),
  // Built from parts: the code of a part runs in a hidden iframe, and what it draws is in the page.
  '/parts': `<title>Parts</title><div id=app></div><iframe name=part src="/leaves" style="display:none"></iframe><script>app.attachShadow({mode:'open'}).innerHTML='<label>Cover <input type=file></label><button onclick="document.title=\\'uploaded\\'">Upload</button>'</script>`,
  '/nested': (url, _q, res) =>
    res.end(
      `<title>Nested</title><iframe id=o src="http://localhost:${url.searchParams.get('port')}/siblings" width=700 height=400></iframe>`,
    ),
});

const fillAndSend = (frame, value) =>
  `const f = ${frame}; await f.getByLabel('Name').fill('${value}'); await f.getByRole('button',{name:'Send'}).click(); return await f.locator('#o').textContent()`;

test('same-origin iframe with borders and margins', async () => {
  assert.equal(
    await b.mcp.run(fillAndSend("page.frameLocator('#one')", 'x'), {
      tab: await b.open('/single'),
    }),
    'A:x',
  );
});

test('sibling iframes are told apart', async () => {
  const tab = await b.open('/siblings');
  assert.equal(await b.mcp.run(fillAndSend("page.frameLocator('#b')", '2'), { tab }), 'B:2');
  assert.equal(
    await b.mcp.run(fillAndSend("page.frameLocator('iframe').first()", '1'), { tab }),
    'A:1',
  );
});

test('cross-origin iframe below the fold', async () => {
  const tab = await b.open(`/cross?port=${b.site.port}`);
  assert.equal(await b.mcp.run(fillAndSend("page.frameLocator('#x')", 'far'), { tab }), 'B:far');
  assert.equal(
    await b.mcp.run(
      "const n = page.frameLocator('#x').getByLabel('Name'); await n.fill(''); await n.pressSequentially('typed'); return await n.inputValue()",
      { tab },
    ),
    'typed',
  );
});

test('nested cross-origin iframes', async () => {
  const tab = await b.open(`/nested?port=${b.site.port}`);
  assert.equal(
    await b.mcp.run(fillAndSend("page.frameLocator('#o').frameLocator('#b')", 'deep'), { tab }),
    'B:deep',
  );
});

test('snapshots include iframes and their refs work', async () => {
  const tab = await b.open(`/nested?port=${b.site.port}`);
  const { text } = await b.mcp.call('snapshot', { tab });
  const refs = [...text.matchAll(/button "Send".*\[ref=(f\d+e\d+)\]/g)].map((m) => m[1]);
  assert.equal(refs.length, 2, text);
  const boxes = [...text.matchAll(/textbox "Name".*\[ref=(f\d+e\d+)\]/g)].map((m) => m[1]);
  assert.equal(
    await b.mcp.run(
      `await page.fill('${boxes[1]}','ref'); await page.click('${refs[1]}'); return await page.frameLocator('#o').frameLocator('#b').locator('#o').textContent()`,
      { tab },
    ),
    'B:ref',
  );
});

test('reading many iframes takes a few calls for each, not for each pair', async () => {
  const tab = await b.open('/many');
  await b.mcp.run("await page.waitForLoadState('load')", { tab });
  const count = await countCalls(b.chrome);
  // On first sight each document needs the engine and its token.
  for (const most of [150, 60]) {
    const { value, counts } = await count(() => b.mcp.call('snapshot', { tab, full: true }));
    const buttons = [...value.text.matchAll(/button "Button (\d+)" \[ref=(\w+)\]/g)];
    assert.deepEqual(
      buttons.map(([, number]) => Number(number)),
      Array.from({ length: 16 }, (_, i) => i),
    );
    assert.ok(counts.executeScript <= most, `${counts.executeScript} calls`);
    const [, , ref] = buttons[11];
    const code = `await page.locator('${ref}').click(); return await page.locator('${ref}').textContent()`;
    if (most === 60) assert.equal(await b.mcp.run(code, { tab }), 'Clicked 11');
  }
});

test('a wrong frame selector explains itself', async () => {
  const { text } = await b.mcp.call('run', {
    code: "await page.frameLocator('h1').locator('a').click()",
    tab: await b.open('/single'),
  });
  assert.match(text, /needs an iframe/);
});

test('scripts run in iframes of any site, in the world of the iframe', async () => {
  const tab = await b.open(`/with-shadow?port=${b.site.port}`);
  for (const name of ['same', 'other']) {
    const code = `const f = page.frameLocator('iframe[name=${name}]');
      return [await f.locator('.s').first().evaluate((e, x) => e.textContent + x + window.mark, 1),
        await f.locator('.s').evaluateAll((all) => all.map((e) => e.textContent)), await f.locator('.none').evaluateAll((all) => all.length),
        await f.locator('#h').evaluate(async (e) => { await 0; return e.id + document.querySelectorAll('[data-mcp-mark]').length })]`;
    assert.deepEqual(await b.mcp.run(code, { tab }), ['a1inside', ['a', 'b'], 0, 'h0'], name);
  }
  const failing =
    "await page.frameLocator('iframe[name=other]').locator('#h').evaluate(() => { throw new Error('inner problem') })";
  assert.match(
    (await b.mcp.call('run', { code: failing, tab })).text,
    /Page error: Error: inner problem/,
  );
});

test('files are uploaded in iframes of other sites', async () => {
  const tab = await b.open(`/with-shadow?port=${b.site.port}`);
  const folder = path.join(b.chrome.home, 'files');
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'upload.txt');
  fs.writeFileSync(file, 'content');
  const code = `const input = page.frameLocator('iframe[name=other]').locator('#f'); await input.setInputFiles(${JSON.stringify(file)}); return await input.evaluate((e) => e.files[0].text())`;
  assert.equal(await b.mcp.run(code, { tab }), 'content');
});

test('frames are listed and found by name or address', async () => {
  const tab = await b.open(`/nested?port=${b.site.port}`);
  const code = `const frames = await page.frames(); const inner = await page.frame({url: '/inner-b'}); await inner.getByLabel('Name').fill('q');
    return [frames.map((f) => new URL(f.url()).pathname), await inner.evaluate(() => document.title), await inner.evaluate((x) => x + document.querySelector('#n').value, 1), await page.frame('nothing')]`;
  assert.deepEqual(await b.mcp.run(code, { tab }), [
    ['/nested', '/siblings', '/inner-a', '/inner-b'],
    'B',
    '1q',
    null,
  ]);
});

test('elements in iframes that are higher than the window can be clicked', async () => {
  const tab = await b.open(`/high?port=${b.site.port}`);
  for (const id of ['page', 'box']) {
    const code = `const f = page.frameLocator('#${id}');
      for (const top of [40, 2900, 1500, 40]) await f.getByRole('button', { name: 'At ' + top }).click();
      return await f.locator('body').evaluate(() => log)`;
    assert.deepEqual(await b.mcp.run(code, { tab }), [40, 2900, 1500, 40], id);
  }
});

test('a script in an iframe ends when the iframe goes away', async () => {
  const wait = 'await new Promise((resolve) => setTimeout(resolve, 20000))';
  const leave = {
    removed: (id) => `parent.postMessage('${id}', '*')`,
    'on another page': () => "location.href = location.href.replace('leaves', 'inner-a')",
  };
  for (const [how, step] of Object.entries(leave))
    for (const id of ['other', 'same']) {
      const tab = await b.open(`/leaving?port=${b.site.port}`);
      await b.mcp.run('await page.reload()', { tab });
      const code = `await page.frameLocator('#${id}').locator('p').evaluate(async () => { ${step(id)}; ${wait}; })`;
      const started = Date.now();
      const { text, isError } = await b.mcp.call('run', { tab, code, timeoutMs: 9000 });
      assert.ok(isError);
      assert.match(text, /The iframe was removed or went to another page/, `${id} is ${how}`);
      assert.ok(Date.now() - started < 4000, `${id} is ${how}`);
      assert.equal(await b.mcp.run('return 1', { tab }), 1);
    }
});

test('an element that is in the page and not in the iframe is pointed out', async () => {
  const tab = await b.open('/parts');
  const inPart = `const part = (await page.frames()).find((f) => f.name() === 'part');`;
  for (const [step, found] of [
    ["part.getByRole('button', {name: 'Upload'}).click({timeout: 300})", '1 element'],
    ["part.locator('input[type=file]').setInputFiles([], {timeout: 300})", '1 element'],
    ["page.frameLocator('iframe').getByText('Upload').click({timeout: 300})", '1 element'],
  ]) {
    const { text, isError } = await b.mcp.call('run', { tab, code: `${inPart} await ${step}` });
    assert.ok(isError, text);
    assert.match(text, /no element matches/);
    assert.match(text, new RegExp(`not in this iframe, but ${found} .* in the page itself`), step);
  }
  const nowhere = `${inPart} await part.locator('#nowhere').click({timeout: 300})`;
  assert.doesNotMatch((await b.mcp.call('run', { tab, code: nowhere })).text, /in the page itself/);
});
