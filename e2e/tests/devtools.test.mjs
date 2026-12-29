import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import path from 'node:path';
import { useBrowser } from '../lib/setup.mjs';

const b = useBrowser(12414, {
  '/logs': `<title>Logs</title><button id=e>E</button><script>console.log('start',{a:1,b:[1,2]});console.warn('careful');for(let i=0;i<3;i++)console.log('same');setTimeout(()=>{throw new Error('boom')},0);e.onclick=()=>console.error('clicked')</script>`,
  '/api': (url, request, response) => {
    let body = '';
    request.on('data', (d) => (body += d));
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      response.setHeader('set-cookie', 'sid=secret');
      response.end(
        JSON.stringify({
          method: request.method,
          q: url.searchParams.get('q'),
          body,
          cookie: request.headers.cookie ?? '',
        }),
      );
    });
  },
  '/app': `<title>App</title><button id=go onclick="fetch('/api?q=1',{method:'POST',headers:{authorization:'Bearer t'},body:'{&quot;x&quot;:1}'}).then(r=>r.json()).then(d=>o.textContent=d.method)">Load</button><p id=o></p>`,
  '/phone':
    '<title>Phone</title><meta name=viewport content="width=device-width,initial-scale=1"><p>Text',
  '/framed': (_url, request, response) =>
    response.end(
      `<title>Framed</title><iframe src="http://localhost:${request.socket.localPort}/deep" style="position:absolute;left:50px;top:60px;border:5px solid;width:300px;height:200px"></iframe>`,
    ),
  '/deep':
    '<title>Deep</title><button style="position:absolute;left:20px;top:30px;width:100px">Deep</button>',
  '/slow-start':
    '<title>Slow start</title><h1>Hello</h1><script>const end=performance.now()+150;while(performance.now()<end);</script>',
  '/tall':
    '<title>Tall</title><body style="margin:0"><div style="height:2500px;background:linear-gradient(red,blue)"></div><div id=box style="width:120px;height:80px;background:green"></div>',
});

/** Width and height of a JPEG or PNG. */
function size(base64) {
  const data = Buffer.from(base64, 'base64');
  if (data[0] === 0x89) return [data.readUInt32BE(16), data.readUInt32BE(20)];
  for (let i = 2; ; i += 2 + data.readUInt16BE(i + 2))
    if (data[i + 1] >= 0xc0 && data[i + 1] <= 0xc2)
      return [data.readUInt16BE(i + 7), data.readUInt16BE(i + 5)];
}

test('console returns messages and errors from before the call', async () => {
  const tab = await b.open('/logs');
  const all = await b.mcp.run('return await page.console()', { tab });
  assert.deepEqual(
    all.map((m) => [m.level, m.count ?? 1]),
    [
      ['log', 1],
      ['warning', 1],
      ['log', 3],
      ['error', 1],
    ],
  );
  assert.match(all[0].text, /^start \{"a":1,"b":\[1,2\]\}$/);
  assert.match(all[3].text, /boom/);
  assert.match(all[3].source, /\/logs:\d+$/);
  const errors = await b.mcp.run(
    "await page.console({clear:true}); await page.click('#e'); return await page.console({level:'error'})",
    { tab },
  );
  assert.deepEqual(
    errors.map((m) => m.text),
    ['clicked'],
  );
});

test('network recording spans calls, reads bodies and hides credentials', async () => {
  const tab = await b.open('/app');
  await b.mcp.run('await page.network.start()', { tab });
  await b.mcp.run("await page.click('#go'); await page.waitForFunction(() => o.textContent)", {
    tab,
  });
  const [request, ...rest] = await b.mcp.run('return await page.network.stop({bodies:true})', {
    tab,
  });
  assert.equal(rest.length, 0);
  assert.equal(request.method, 'POST');
  assert.equal(request.status, 200);
  assert.equal(request.requestBody, '{"x":1}');
  assert.match(request.body, /"q":"1"/);
  assert.equal(request.requestHeaders.authorization, '[hidden]');
  assert.ok(!JSON.stringify(request.responseHeaders).includes('secret'));
});

test('requests are sent from the page', async () => {
  const response = await b.mcp.run(
    "return await page.request('/api?q=7',{method:'PUT',body:{a:1}})",
    { tab: await b.open('/app') },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(
    [response.body.method, response.body.q, response.body.body],
    ['PUT', '7', '{"a":1}'],
  );
});

test('screenshots of the viewport, the full page and an element, in the background', async () => {
  const tab = await b.open('/tall');
  const [w, h] = await b.mcp.run(
    'return await page.evaluate(() => [document.documentElement.clientWidth, innerHeight])',
    { tab },
  );
  // A classic scrollbar may or may not be part of the image.
  const isViewport = ([width, height]) =>
    assert.ok(
      height === h && width >= w && width <= w + 20,
      `${width}x${height}, expected ${w}x${h}`,
    );
  isViewport(size((await b.mcp.call('screenshot', { tab })).images[0].data));
  // Too high for one image that a model can read, so it comes in two.
  const { images } = await b.mcp.call('screenshot', { tab, fullPage: true });
  assert.deepEqual(
    images.map(({ data }) => size(data)[1]),
    [1290, 1290],
  );
  // Small elements are enlarged for a model, so that details can be seen, but not in files.
  const box = await b.mcp.call('screenshot', { tab, selector: '#box' });
  assert.deepEqual(size(box.images[0].data), [360, 240]);
  assert.match(box.text, /Note: Enlarged: 3 image pixels are one CSS pixel/);
  const boxFile = path.join(b.chrome.home, 'box.png');
  await b.mcp.call('screenshot', { tab, selector: '#box', path: boxFile });
  assert.deepEqual(size(fs.readFileSync(boxFile).toString('base64')), [120, 80]);
  const file = path.join(b.chrome.home, 'shot.png');
  assert.match((await b.mcp.call('screenshot', { tab, path: file })).text, /Saved to/);
  isViewport(size(fs.readFileSync(file).toString('base64')));
  const run = await b.mcp.call('run', {
    tab,
    code: "await page.screenshot({ scale: 'css' }); const box = page.locator('#box'); await box.screenshot({ scale: 1 }); await box.screenshot({ scale: 2, padding: 10 })",
  });
  const [page, exact, padded] = run.images.map(({ data }) => size(data));
  isViewport(page);
  assert.deepEqual(exact, [120, 80]);
  // Less than 10 pixels where the page ends.
  assert.ok(
    padded[0] > 240 && padded[0] <= 280 && padded[1] > 160 && padded[1] <= 200,
    `${padded}`,
  );
});

test('a phone is emulated until the script ends', async () => {
  const tab = await b.open('/phone');
  const look = `await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio, navigator.maxTouchPoints])`;
  const before = await b.mcp.run(`return ${look}`, { tab });
  const phone = `await page.setViewportSize({ width: 390, height: 844, mobile: true, scale: 3 })`;
  assert.deepEqual(await b.mcp.run(`${phone}; return ${look}`, { tab }), [390, 844, 3, 5]);
  assert.deepEqual(await b.mcp.run(`return ${look}`, { tab }), before);
  // Also after a script that fails.
  assert.ok((await b.mcp.call('run', { tab, code: `${phone}; throw new Error('x')` })).isError);
  assert.deepEqual(await b.mcp.run(`return ${look}`, { tab }), before);
});

test('viewport size can be changed and restored', async () => {
  const code =
    'const w = () => page.evaluate(() => innerWidth); const a = await w(); await page.setViewportSize({width:400,height:700}); const m = await w(); await page.setViewportSize(null); return [m, await w() === a]';
  assert.deepEqual(await b.mcp.run(code, { tab: await b.open('/tall') }), [400, true]);
});

test('the window has its size back although the script did not wait for a change', async () => {
  const tab = await b.open('/tall');
  const width = 'await page.evaluate(() => [innerWidth, navigator.maxTouchPoints])';
  const before = await b.mcp.run(`return ${width}`, { tab });
  const change = 'page.setViewportSize({ width: 390, height: 600, mobile: true })';
  for (const code of [`${change}; return 1`, `${change}; throw new Error('x')`])
    for (let i = 0; i < 5; i += 1) {
      await b.mcp.call('run', { tab, code });
      assert.deepEqual(await b.mcp.run(`return ${width}`, { tab }), before, code);
    }
});

test('a window size that is there already is not waited for', async () => {
  const code = `const phone = (scale) => page.setViewportSize({ width: 390, height: 700, mobile: true, scale });
    await phone(1); const started = Date.now();
    for (const scale of [1, 1, 2]) await phone(scale);
    const again = Date.now() - started; await page.setViewportSize(null); await page.setViewportSize(null);
    return [again, Date.now() - started - again, await page.evaluate(() => devicePixelRatio)]`;
  const [again, back] = await b.mcp.run(code, { tab: await b.open('/tall') });
  assert.ok(again < 200, `${again} ms to set the size three more times`);
  assert.ok(back < 350, `${back} ms to go back twice`);
});

test('large data goes into a file, and long logs do not hide the result', async () => {
  const tab = await b.open('/app');
  const code = `const rows = Array.from({ length: 20000 }, (_, i) => ({ id: i, name: '订单, ' + i }));
    const file = await page.save('orders.csv', rows); return file`;
  const { path: file, bytes } = await b.mcp.run(code, { tab });
  assert.ok(file.startsWith(path.join(b.chrome.home, 'files')), file);
  assert.equal(path.basename(file), 'orders.csv');
  const content = fs.readFileSync(file, 'utf8').split('\n');
  assert.deepEqual(
    [content[0], content[20000], content.length],
    ['id,name', '19999,"订单, 19999"', 20002],
  );
  assert.equal(fs.statSync(file).size, bytes);
  for (const name of ['../a.json', '/tmp/a.json', 'run.sh', '.zshrc']) {
    const { text } = await b.mcp.call('run', { tab, code: `await page.save('${name}', 'x')` });
    assert.match(text, /needs a file name without a folder/, name);
  }
  const noisy = "for (let i = 0; i < 9000; i++) console.log('line', i); ";
  const long = await b.mcp.call('run', { tab, code: `${noisy} return 'x'.repeat(50000)` });
  assert.match(
    long.text,
    /line 0\n[\s\S]*left out[\s\S]*line 8999\n=> x+\n… \d+ more characters; .*page\.save/,
  );
  const failed = await b.mcp.call('run', { tab, code: `${noisy} throw new Error('at the end')` });
  assert.match(failed.text, /line 8999\nError: at the end/);
  assert.ok(failed.text.length < 31000);
});

test('data of many quotes fits into a file, and too much for a call is an error at once', async () => {
  const tab = await b.open('/app');
  // Quotes take twice the space in the messages of Chrome, which has a limit of 64 MB.
  const save = `const file = await page.save('quotes.txt', '"'.repeat(34 * 1024 * 1024) + 'ä'); return file`;
  const { path: file, bytes } = await b.mcp.run(`state.kept = 1; ${save}`, { tab });
  assert.equal(bytes, 34 * 1024 * 1024 + 2);
  assert.equal(fs.statSync(file).size, bytes);
  assert.equal(fs.readFileSync(file, 'utf8').slice(-2), '"ä');
  for (const [step, message] of [
    ["page.save('big.txt', 'x'.repeat(41 * 1024 * 1024))", /page\.save: 41 MB are too much/],
    [
      `page.evaluate((text) => text.length, '"'.repeat(34 * 1024 * 1024))`,
      /evaluate: .*too much data/,
    ],
  ]) {
    const { text } = await b.mcp.call('run', { tab, timeoutMs: 20_000, code: `await ${step}` });
    assert.match(text, message);
    assert.equal(await b.mcp.run('return state.kept', { tab }), 1, 'the sandbox was not reset');
  }
});

test('script errors point at the line, page errors keep their message', async () => {
  const tab = await b.open('/app');
  assert.match(
    (await b.mcp.call('run', { tab, code: 'const a = 1;\nconst b = a.x.y;' })).text,
    /TypeError: .*\(script line 2\)/,
  );
  assert.match(
    (
      await b.mcp.call('run', {
        tab,
        code: "await page.evaluate(() => { throw new Error('in page') })",
      })
    ).text,
    /Page error: Error: in page/,
  );
  assert.match((await b.mcp.call('run', { tab, code: 'return ][' })).text, /SyntaxError/);
});

test('performance traces are summarized and insights explained', async () => {
  const tab = await b.open('/slow-start');
  const { path: file, summary } = await b.mcp.run(
    'await page.trace.start({reload:true}); return await page.trace.stop()',
    { tab },
  );
  assert.ok(fs.statSync(file).size > 1000);
  assert.match(summary, /Page http:.*\/slow-start\nLCP \d+ ms, CLS/);
  assert.match(summary, /Long tasks: [1-9]\d*, longest \d{3} ms/);
  const detail = await b.mcp.run(
    `return await page.trace.analyze(${JSON.stringify(file)}, 'LCPBreakdown')`,
    { tab },
  );
  assert.match(detail, /LCP breakdown/);
});

test('GIF recordings are saved', async () => {
  const tab = await b.open('/tall');
  const result = await b.mcp.run(
    "await page.gif.start({fps:8,maxWidth:300}); for (const c of ['red','lime','blue']) { await page.evaluate((c) => { document.body.style.background = c; document.body.firstElementChild.style.background = c }, c); await page.waitForTimeout(250); } return await page.gif.stop()",
    { tab },
  );
  const bytes = fs.readFileSync(result.path);
  assert.equal(bytes.subarray(0, 6).toString(), 'GIF89a');
  assert.ok(result.frames >= 3, `${result.frames} frames`);
  assert.ok(bytes.readUInt16LE(6) <= 300);
});

/** Plays the user's part in choosing an element, through a connection of its own. */
async function userOf(path) {
  const { targetInfos } = await b.chrome.cdp('Target.getTargets');
  const { sessionId } = await b.chrome.cdp('Target.attachToTarget', {
    targetId: targetInfos.find((t) => t.type === 'page' && t.url.endsWith(path)).targetId,
    flatten: true,
  });
  const picker = async () => {
    for (;;) {
      const { result } = await b.chrome.cdp(
        'Runtime.evaluate',
        { expression: "!!document.getElementById('mcp-chrome-pro-picker')" },
        sessionId,
      );
      if (result.value) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const click = async (x, y) => {
    await picker();
    // Input goes to the iframe below until the browser has drawn what now covers it.
    await new Promise((resolve) => setTimeout(resolve, 150));
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      const button = type === 'mouseMoved' ? 'none' : 'left';
      const event = { type, x, y, button, clickCount: 1 };
      await b.chrome.cdp('Input.dispatchMouseEvent', event, sessionId);
    }
  };
  return { sessionId, picker, click };
}

test('the user can pick an element in an iframe of another site', async () => {
  const tab = await b.open('/framed');
  await b.mcp.run("await page.waitForLoadState('load')", { tab });
  const { click } = await userOf('/framed');
  const picked = b.mcp.run('return await page.pickElement()', { tab });
  // The iframe starts at 50, 60 with a border of 5, and the button in it at 20, 30.
  await click(50 + 5 + 20 + 40, 60 + 5 + 30 + 10);
  const { selector, preview, box, layout } = await picked;
  assert.match(preview, /<button/);
  assert.deepEqual([box.x, box.y, box.width], [20, 30, 100]);
  assert.match(layout[0], /position absolute/);
  assert.equal(
    await b.mcp.run(`return await page.locator(${JSON.stringify(selector)}).textContent()`, {
      tab,
    }),
    'Deep',
  );
});

test('the user can pick an element or cancel', async () => {
  const tab = await b.open('/app');
  const { sessionId, picker, click } = await userOf('/app');
  const picked = b.mcp.run("return await page.pickElement('Click Load')", { tab });
  await click(20, 18);
  const { selector } = await picked;
  assert.equal(
    await b.mcp.run(`return await page.locator(${JSON.stringify(selector)}).textContent()`, {
      tab,
    }),
    'Load',
  );
  const cancelled = b.mcp.call('run', { code: 'await page.pickElement()', tab });
  await picker();
  await b.chrome.cdp(
    'Input.dispatchKeyEvent',
    { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
    sessionId,
  );
  assert.match((await cancelled).text, /cancelled/);
});
