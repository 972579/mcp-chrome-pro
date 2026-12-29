/** Explaining styles and trying out others. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';

/** A page on which two elements take turns in having the id `x`. */
const turns = `<!doctype html><title>Turns</title><style>.one{width:100px;color:red}.two{width:200px;color:blue}</style>
<div class=one id=x>1</div><div class=two>2</div><script>const all=document.querySelectorAll('div');let i=0;
const turn=()=>{all[i%2].id='';i++;all[i%2].id='x';setTimeout(turn)};turn()</script>`;
const css = `body { color: rgb(1, 2, 3); font: 14px/1.5 sans-serif }
.card { margin: 20px; color: red; transition: color 5s }
.box .card { margin-top: 0 !important }
@layer base, theme;
@layer theme { .btn { color: green } }
@layer base { .btn { color: gray !important } }
@media (min-width: 10px) { .btn { padding: 4px 12px } }
#wide { width: 280px }
@layer base { .bar { color: green !important } }
.bar { color: blue !important }`;
const b = useBrowser(12443, {
  '/page': (_url, request, response) => {
    response.end(`<!doctype html><title>Page</title><link rel=stylesheet href="/app.css?v=3">
<style data-vite-dev-id="/repo/src/Bar.vue?vue&type=style">.bar{display:flex;gap:8px;width:300px}</style>
<div class=box><div class=card id=q style="opacity:.5">Hi</div></div>
<div class=bar><button class=btn id=b1>One</button><button class=btn id=wide>Two</button></div>
<div id=host></div><iframe id=f src="http://localhost:${request.socket.localPort}/inner"></iframe>
<script>b1.__vueParentComponent={type:{},parent:{type:{__file:'/repo/src/Bar.vue'}}};
host.attachShadow({mode:'open'}).innerHTML='<p class=card>shadow</p>'</script>`);
  },
  // Styles that a script adds to the page are not allowed here.
  '/strict': (_url, _request, response) => {
    response.setHeader('content-security-policy', "style-src 'self'");
    response.end(
      '<!doctype html><title>Strict</title><link rel=stylesheet href="/app.css"><p class=card>x</p>',
    );
  },
  '/app.css': (_url, _request, response) => {
    response.setHeader('content-type', 'text/css');
    response.end(css);
  },
  '/turns': turns,
  '/inner':
    '<!doctype html><title>Inner</title><style>\n.card{padding:4px}</style><b class=card>inner</b>',
});
const open = async (path = '/page') => {
  const tab = await b.open(path);
  await b.mcp.run("await page.waitForLoadState('load')", { tab });
  return tab;
};

test('inspect names the rule that decides, where it is, and what it overrides', async () => {
  const tab = await open();
  const card = await b.mcp.run("return await page.inspect('#q')", { tab });
  assert.equal(card.element, 'div#q.card');
  assert.equal(card.box.margin, '0px 20px 20px 20px');
  assert.deepEqual(
    card.styles.filter((line) => /^(margin|opacity)/.test(line)),
    [
      'margin-top: 0px ← .box .card { margin-top: 0 !important } (/app.css:3); overrides .card { margin: 20px } (/app.css:2)',
      'margin-right, margin-bottom, margin-left: 20px ← .card { margin: 20px } (/app.css:2)',
      'opacity: 0.5 ← style attribute { opacity: .5 }',
    ],
  );
  const button = await b.mcp.run(
    "return await page.locator('#b1').inspect({ props: ['color', 'padding', 'fontStyle'] })",
    { tab },
  );
  assert.equal(button.file, '/repo/src/Bar.vue');
  assert.match(button.layout[1], /^flex item of div\.bar \(row, nowrap, .*gap 8px\)/);
  assert.match(
    button.styles[0],
    /gray !important \} \(\/app\.css:6\) in @layer base; overrides .*theme$/,
  );
  assert.match(button.styles[1], /^padding: 4px 12px ← .* in @media \(min-width: 10px\)$/);
  assert.match(button.styles[2], /^font-style: normal ← /);
  // The browser has a rule for this element, too, which has no layer, like the second one here.
  assert.deepEqual(
    await b.mcp.run("return (await page.inspect('.bar', { props: 'color' })).styles", { tab }),
    [
      'color: rgb(0, 128, 0) ← .bar { color: green !important } (/app.css:9) in @layer base; overrides .bar { color: blue !important } (/app.css:10)',
    ],
  );
  const wide = await b.mcp.run(
    "return (await page.locator('#wide').inspect({ props: 'width' })).styles[0]",
    { tab },
  );
  assert.match(wide, /\{ width: 280px \} \(\/app\.css:8\); the layout gives it another size/);
  const inner = await b.mcp.run(
    "return (await page.frameLocator('#f').locator('.card').inspect({ props: 'padding' })).styles",
    { tab },
  );
  assert.deepEqual(inner, ['padding: 4px ← .card { padding: 4px } (<style> in /inner:2)']);
  assert.equal(
    await b.mcp.run(
      'return await page.evaluate(() => /data-mcp/.test(document.documentElement.outerHTML))',
      { tab },
    ),
    false,
    'marks stay in the page',
  );
});

test('elements can be inspected at the same time, and keep their attributes', async () => {
  const tab = await open();
  const code = `await page.evaluate(() => { b1.setAttribute('data-mcp-mark', 'original'); window.changes = [];
      new MutationObserver((all) => changes.push(...all.map((change) => change.attributeName))).observe(b1, { attributes: true, attributeFilter: ['data-mcp-mark'] }); });
    const card = page.frameLocator('#f').locator('.card');
    const [one, two, inner, text, other] = await Promise.all([
      page.inspect('#b1', { props: 'color' }), page.inspect('#b1', { props: 'padding' }),
      card.inspect({ props: 'padding' }), card.evaluate((element) => element.textContent), page.inspect('#q', { props: 'opacity' })]);
    return [one.styles.length, two.styles[0].slice(0, 17), inner.styles.length, text, other.styles.length,
      await page.getAttribute('#b1', 'data-mcp-mark'), await page.evaluate(() => [changes, b1.getAttributeNames()])]`;
  assert.deepEqual(await b.mcp.run(code, { tab }), [
    ...[1, 'padding: 4px 12px', 1, 'inner', 1, 'original'],
    [[], ['class', 'id', 'data-mcp-mark']],
  ]);
});

test('size and styles are those of the same element', async () => {
  const tab = await open('/turns');
  const code = `const all = []; for (let i = 0; i < 40; i++) all.push(await page.inspect('#x', { props: ['color'] }));
    return all.map(({ element, box, styles }) => [element, box.width, styles[0].split(' ← ')[1].split(' ')[0]].join())`;
  const seen = new Set(await b.mcp.run(code, { tab }));
  assert.deepEqual([...seen].sort(), ['div#x.one,100,.one', 'div#x.two,200,.two']);
});

test('previews change the page, say what does not work, and can be taken back', async () => {
  const tab = await open();
  const look = `await page.evaluate(() => { const s = (e) => { const c = getComputedStyle(e); return [c.color, c.marginTop, c.opacity, c.borderTopLeftRadius].join(); };
    return [s(q), s(host.shadowRoot.querySelector('p')), document.adoptedStyleSheets.length, q.getAttribute('style')]; })`;
  // Transitions take 5 seconds, so the first look has to come after them.
  const still = "await page.css.preview('.card', { transition: 'none' });";
  const before = await b.mcp.run(`${still} const r = ${look}; await page.css.reset(); return r`, {
    tab,
  });
  const first = await b.mcp.run(
    "return await page.css.preview('.card', { marginTop: 7, color: 'blue', borderRadius: 16, opacity: 1 })",
    { tab },
  );
  assert.equal(first.matched, 2);
  assert.ok(first.changed.includes('.card color: rgb(255, 0, 0) → rgb(0, 0, 255)'));
  assert.deepEqual(first.withoutEffect, [
    'margin-top: 0px ← .box .card { margin-top: 0 !important } (/app.css:3); overrides .card { margin: 20px } (/app.css:2)',
    'opacity: 0.5 ← style attribute { opacity: .5 }',
  ]);
  const second = await b.mcp.run("return await page.css.preview('.btn { color: black }')", { tab });
  assert.deepEqual(second.changed, []);
  assert.match(
    second.withoutEffect[0],
    /^color: rgb\(128, 128, 128\) ← .btn \{ color: gray !important \}/,
  );
  assert.match(
    await b.mcp.run('return await page.css.export()', { tab }),
    /border-radius: 16px;[\s\S]*\.btn \{\n  color: black; \/\* replaces \.btn \{ color: gray !important \} \(\/app\.css:6\) in @layer base \*\/\n\}/,
  );
  const during = await b.mcp.run(`${still} return ${look}`, { tab });
  assert.match(during[1], /^rgb\(0, 0, 255\),7px,1,16px$/);
  assert.deepEqual(await b.mcp.run(`return await page.css.reset('${second.id}')`, { tab }), [
    second.id,
  ]);
  await b.mcp.run('await page.css.reset()', { tab });
  const after = await b.mcp.run(`${still} const r = ${look}; await page.css.reset(); return r`, {
    tab,
  });
  assert.deepEqual(after, before);
  const frame = await b.mcp.run(
    "return await page.css.preview('.card', { color: 'teal' }, { frame: '#f' })",
    { tab },
  );
  assert.equal(frame.changed.length, 1);
});

test('reset and export cover the iframes, too', async () => {
  const tab = await open();
  await b.mcp.run('await page.css.reset()', { tab });
  await b.mcp.run(
    "await page.css.preview('.card', { zIndex: 5 }); await page.css.preview('.card', { zIndex: 6 }, { frame: '#f' })",
    { tab },
  );
  const css = await b.mcp.run('return await page.css.export()', { tab });
  assert.match(css, /z-index: 5;[^]*iframe[^]*z-index: 6;/);
  const look = `const read = (e) => getComputedStyle(e).zIndex; return [await page.locator('#q').evaluate(read), await page.frameLocator('#f').locator('.card').evaluate(read)]`;
  assert.deepEqual(await b.mcp.run(look, { tab }), ['5', '6']);
  assert.equal(await b.mcp.run('return (await page.css.reset()).length', { tab }), 2);
  assert.deepEqual(await b.mcp.run(look, { tab }), ['auto', 'auto']);
});

test('previews take all selectors that the browser takes', async () => {
  const tab = await open();
  const preview = (css) =>
    b.mcp.run(
      `const { matched, changed } = await page.css.preview(${JSON.stringify(css)}); await page.css.reset(); return [matched, changed.length]`,
      { tab },
    );
  // Matched elements, and what is different now: nobody points at anything or has the focus.
  for (const [selector, ...expected] of [
    ['#b1:focus-visible', 1, 0],
    ['.bar:focus-within', 1, 0],
    ['.btn:is(:hover, :focus)', 2, 0],
    ['.bar:has(.btn:hover)', 1, 0],
    ['.btn::before', 2, 0],
    ['.bar > ::before', 2, 0],
    ['.btn::part(label)', 2, 0],
    ['.btn:not(:hover)', 2, 1],
    ['.btn:not(.none:hover, :active)', 2, 1],
    ['.btn:not(:not(:hover))', 2, 0],
    ['[class=":hover"], #b1', 1, 1],
  ])
    assert.deepEqual(await preview(`${selector} { outline-width: 7px }`), expected, selector);
  // Rules in others: only the buttons in the bar.
  const nested = '.bar { &:hover { gap: 1px } .btn { outline-width: 7px } }';
  assert.deepEqual(await preview(nested), [3, 1]);
  // Only the `&` that is not a character stands for the rule around.
  await b.mcp.run("await page.evaluate(() => b1.setAttribute('title', 'A&B'))", { tab });
  for (const inner of ['& [title="A&B"]', '[title="A&B"]', '& [title=A\\&B]'])
    assert.deepEqual(await preview(`.bar { ${inner} { outline-width: 7px } }`), [1, 1], inner);
});

test('previews work where the page forbids other styles, and mistakes are explained', async () => {
  const tab = await open('/strict');
  const code = `await page.css.preview('.card', { outline: '3px solid red', colour: 'red' });
    return await page.evaluate(() => getComputedStyle(document.querySelector('.card')).outlineStyle)`;
  assert.equal(await b.mcp.run(code, { tab }), 'solid');
  for (const [args, message] of [
    ["'.nope', { color: 'red' }", /No element matches/],
    ["'.card', { color: 'nocolor' }", /no valid declaration in this CSS\. Check color/],
    ["':::', { color: 'red' }", /no valid style rule/],
    ["'.card'", /needs a selector and styles, or CSS/],
  ]) {
    const { text } = await b.mcp.call('run', { tab, code: `await page.css.preview(${args})` });
    assert.match(text, message);
  }
  const mixed =
    "return (await page.css.preview('.card', { color: 'teal', colour: 'red' })).invalid";
  assert.deepEqual(await b.mcp.run(mixed, { tab }), ['colour: red']);
});

test('previews end with the session that made them, and only those', async () => {
  const tab = await open('/strict');
  const [one, two] = [await new McpClient(b.port).connect(), await new McpClient(b.port).connect()];
  await one.run("await page.css.preview('.card', { zIndex: 5 })", { tab });
  await two.run("await page.css.preview('.card', { order: 6 })", { tab });
  await one.close();
  const look =
    'return await page.evaluate(() => { const c = getComputedStyle(document.querySelector(".card")); return [c.zIndex, c.order]; })';
  for (let i = 0; i < 40 && (await two.run(look, { tab }))[0] !== 'auto'; i += 1);
  assert.deepEqual(await two.run(look, { tab }), ['auto', '6']);
});
