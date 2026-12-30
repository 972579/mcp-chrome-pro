/** The way from a style that is tried out to the one in the source. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transform } from 'esbuild';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';

/** The page's stylesheet, which the tests change like somebody who edits the source. */
let css;
const original = `:root { --gap: 4px; --brand: var(--blue); --blue: #2468ac }
.card { padding: var(--gap); margin: 20px 10px; color: #123456; width: 300px; transition: all 3s }
.card::before { content: "!"; color: red }
.card:hover { background: yellow }
.link { color: var(--brand) }
.row { display: flex; gap: 8px }
.row > * { widht: 5px; flex: 1 }
@media (max-width: 500px) { .card { padding: 1px } }`;
const body = `<div class=card id=card>Text</div><a class=link href="#">Link</a> <span id=span>Span</span>
<div class=row><b>One</b><b>Two</b></div>`;
/** The same styles as a compiler writes them: in one line, with a map that leads to the source. */
const compile = (sourcefile) =>
  transform(
    `/* A comment */\n.box {\n  color: red;\n  margin: 3px;\n}\n${'.x { top: 0 }\n'.repeat(80)}.box {\n  padding: 5px;\n}`,
    {
      ...{ loader: 'css', minifyWhitespace: true, sourcemap: 'external', sourcefile },
    },
  );
const send = (type, make) => async (_url, _request, response) => {
  response.setHeader('content-type', type);
  response.end(await make());
};
const b = useBrowser(12452, {
  '/compiled': async (_url, _request, response) => {
    const inline = await compile('webpack://app/./src/inline.scss?a1b2');
    const data = Buffer.from(inline.map).toString('base64');
    response.end(`<!doctype html><title>Compiled</title><link rel=stylesheet href="/css/mapped.css">
      <style>${inline.code.replaceAll('.box', '#inline')}\n/*# sourceMappingURL=data:application/json;base64,${data} */</style>
      <link rel=stylesheet href="/css/plain.css"><link rel=stylesheet href="/css/broken.css">
      <p class=box>1</p><p id=inline>2</p><p class=plain>3</p><p class=broken>4</p>`);
  },
  '/css/mapped.css': send(
    'text/css',
    async () =>
      `${(await compile('../src/card.scss')).code}\n/*# sourceMappingURL=mapped.css.map */`,
  ),
  '/css/mapped.css.map': send(
    'application/json',
    async () => (await compile('../src/card.scss')).map,
  ),
  '/css/plain.css': send('text/css', async () =>
    (await compile('x')).code.replaceAll('.box', '.plain'),
  ),
  '/css/broken.css': send(
    'text/css',
    () => '.broken{color:red}\n/*# sourceMappingURL=http://192.0.2.1/x.map */',
  ),
  '/page': (_url, _request, response) =>
    response.end(
      `<!doctype html><title>Tuning</title><link rel=stylesheet href="/app.css">${body}<iframe id=f src="/inner"></iframe>`,
    ),
  '/inner': `<!doctype html><title>Inner</title><style>.card{color:red}</style><b class=card>In</b>`,
  '/app.css': (_url, _request, response) => {
    response.setHeader('content-type', 'text/css');
    response.setHeader('cache-control', 'no-store');
    response.end(css);
  },
});
/** Show the page with its original styles. @returns {Promise<(code: string) => Promise<any>>} */
async function start() {
  css = original;
  const tab = await b.open('/page');
  await b.mcp.run("await page.css.reset(); await page.reload({ waitUntil: 'load' })", { tab });
  return (code) => b.mcp.run(code, { tab });
}
const preview = (selector, styles) =>
  `await page.css.preview(${JSON.stringify(selector)}, ${JSON.stringify(styles)})`;
const valueOf = (name) =>
  `await page.evaluate(() => getComputedStyle(document.getElementById('card')).getPropertyValue('${name}'))`;

test('a new value takes the place of the earlier one, and undo brings that back', async () => {
  const run = await start();
  for (const marginTop of [8, 12, 16]) await run(preview('.card', { marginTop }));
  await run(preview('.card', { color: '#E60012' }));
  const text = await run('return await page.css.export()');
  assert.equal(text.match(/margin-top/g).length, 1, text);
  assert.match(
    text,
    /margin-top: 16px; \/\* replaces \.card \{ margin: 20px 10px \} \(\/app\.css:2\) \*\//,
  );
  assert.match(text, /color: #E60012; \/\* replaces \.card \{ color: #123456 \} \(\/app\.css:2\)/);
  assert.equal(
    await run('return await page.evaluate(() => document.adoptedStyleSheets.length)'),
    1,
  );
  assert.match(await run('return await page.css.undo()'), /^p\d+$/);
  assert.equal(await run(`return ${valueOf('color')}`), 'rgb(18, 52, 86)');
  await run('await page.css.undo()');
  assert.equal(await run(`return ${valueOf('margin-top')}`), '12px');
  // Transitions of the page do not play when styles are taken away.
  assert.equal(await run(`await page.css.reset(); return ${valueOf('margin-top')}`), '20px');
  assert.equal(await run('return await page.css.export()'), '');
  await assert.rejects(run('await page.css.undo()'), /Nothing is being tried out/);
});

test('every declaration is accounted for', async () => {
  const run = await start();
  const card = await run(
    `return ${preview('.card', { padding: 10, margin: '20px 10px', zIndex: 5, width: 280, alignItems: 'center' })}`,
  );
  assert.deepEqual(card.changed, ['.card padding: 4px → 10px', '.card width: 300px → 280px']);
  assert.match(card.sizes[0], /^div#card\.card: 308×[\d.]+ at 18,20 → 300×[\d.]+ at 18,20$/);
  assert.deepEqual(card.hadThisValueBefore, ['.card margin']);
  assert.match(
    card.withoutEffect[0],
    /^\.card z-index: 5 has no effect on div#card\.card: The position: static property prevents z-index/,
  );
  assert.match(
    card.withoutEffect[1],
    /^\.card align-items: center has no effect .* it needs display: flex or grid/,
  );
  const span = await run(`return ${preview('#span', { width: 100, marginTop: 5, color: 'red' })}`);
  assert.equal(span.changed.length, 1);
  assert.match(
    span.withoutEffect[0],
    /#span width: 100px .* display: inline property prevents width/,
  );
  assert.match(span.withoutEffect[1], /#span margin-top: 5px .* no margins above and below/);
  const before = await run(`return ${preview('.card::before', { color: 'blue' })}`);
  assert.deepEqual(before.changed, ['.card::before color: rgb(255, 0, 0) → rgb(0, 0, 255)']);
  const after = await run(`return ${preview('.card::after', { color: 'blue' })}`);
  assert.match(after.withoutEffect[0], /::after is not shown, because it has no content/);
  const hover = await run(`return ${preview('.card:hover', { background: 'lime' })}`);
  assert.deepEqual(hover.changed, []);
  assert.match(hover.notNow[0], /^\.card:hover: only in the state :hover.*page\.hover\(\)/);
  const small = await run(
    "return await page.css.preview('@media (max-width: 400px) { .card { color: red } }')",
  );
  assert.match(small.notNow[0], /only in @media \(max-width: 400px\)/);
  const wide = await run(`return ${preview('.row', { width: 3000 })}`);
  assert.match(wide.warning, /px wider than the window/);
});

test('what was tried out outlives a reload, and verify compares the source with it', async () => {
  const run = await start();
  await assert.rejects(run('await page.css.verify()'), /Nothing was tried out/);
  await run(preview('.card', { padding: 12, color: '#E60012' }));
  // The source is not changed yet, so the page does it only because of the preview.
  const early = await run('return await page.css.verify()');
  assert.equal(early.ok, false);
  assert.deepEqual(early.missing, [
    '.card padding-top: 4px instead of 12px, padding-right: 4px instead of 12px, padding-bottom: 4px instead of 12px, padding-left: 4px instead of 12px ← .card { padding: var(--gap) } (/app.css:2)',
    '.card color: rgb(18, 52, 86) instead of rgb(230, 0, 18) ← .card { color: #123456 } (/app.css:2)',
  ]);
  assert.equal(await run(`return ${valueOf('padding-top')}`), '12px', 'the preview is still there');
  // Half of it is in the source after a reload.
  css = original.replace('padding: var(--gap)', 'padding: 12px');
  await run("await page.reload({ waitUntil: 'load' })");
  const text = await run('return await page.css.export()');
  assert.match(
    text,
    /^\/\* p\d+ not on the page any more, because it was loaded again \*\/\n\.card \{/,
  );
  assert.match(text, /color: #E60012;/);
  const half = await run('return await page.css.verify()');
  assert.equal(half.missing.length, 1);
  assert.match(half.missing[0], /^\.card color/);
  // A further step after the reload counts together with the earlier ones.
  await run(preview('.link', { color: 'teal' }));
  css = css
    .replace('color: #123456', 'color: #E60012')
    .replace('color: var(--brand)', 'color: teal');
  // Like a development server that replaces styles without a reload, below the preview.
  await run(
    "await page.evaluate(() => new Promise((resolve) => { const link = document.querySelector('link'); const next = link.cloneNode(); next.href = '/app.css?new'; next.onload = resolve; link.replaceWith(next); }))",
  );
  const done = await run('return await page.css.verify()');
  assert.deepEqual([done.ok, done.checked], [true, 3]);
  assert.equal(await run('return await page.css.export()'), '');
  assert.equal(
    await run('return await page.evaluate(() => document.adoptedStyleSheets.length)'),
    0,
  );
});

test('verify does not take what it could not compare for done', async () => {
  const run = await start();
  const verify = () => run('return await page.css.verify()');
  const exported = () => run('return await page.css.export()');
  // Nothing on the page is in this state, so there is nothing that could be compared.
  await run(preview('.card:hover', { color: 'teal' }));
  const hover = await verify();
  assert.deepEqual([hover.ok, hover.checked, hover.notChecked], [false, 0, ['.card:hover color']]);
  assert.match(hover.note, /Nothing could be compared.*previews are still there/);
  assert.match(await exported(), /color: teal/);
  // Together with something that can be, the rest is named.
  await run(preview('.link', { color: 'teal' }));
  css = original.replace('color: var(--brand)', 'color: teal');
  await run("await page.reload({ waitUntil: 'load' })");
  const both = await verify();
  assert.deepEqual([both.ok, both.checked, both.notChecked], [true, 1, ['.card:hover color']]);
});

test('steps taken back after a reload leave the earlier ones to be verified', async () => {
  const run = await start();
  const reload = "await page.reload({ waitUntil: 'load' });";
  const verify = () => run('return await page.css.verify()');
  const tryTwo = () =>
    run(`${preview('.card', { color: 'blue' })}; ${preview('.card', { color: 'green' })}`);
  await tryTwo();
  await run(`${reload} await page.css.undo()`);
  const red = await verify();
  assert.equal(red.ok, false);
  assert.match(red.missing[0], /^\.card color: rgb\(18, 52, 86\) instead of rgb\(0, 0, 255\)/);
  assert.match(await run('return await page.css.export()'), /color: blue/);
  css = original.replace('color: #123456', 'color: blue');
  await run(reload);
  const blue = await verify();
  assert.deepEqual([blue.ok, blue.checked], [true, 1]);

  // Without the first of two steps the page has never been seen, so there is nothing to compare with.
  css = original;
  await run(reload);
  await run(
    `const { id } = ${preview('.card', { color: 'blue' })}; ${preview('.link', { color: 'teal' })}; ${reload} await page.css.reset(id)`,
  );
  const unknown = await verify();
  assert.deepEqual([unknown.ok, unknown.checked], [false, 0]);
  assert.match(unknown.notChecked[0], /^p\d+: .*try it out again/);
  assert.match(await run('return await page.css.export()'), /color: teal/);
});

test('verify looks at many elements, and says when there are more', async () => {
  const run = await start();
  const verify = () => run('return await page.css.verify()');
  const fill = (count) =>
    run(
      `await page.evaluate((count) => { document.body.insertAdjacentHTML('beforeend', '<style id=own>.item { color: red }</style>' + '<p class=item>x</p>'.repeat(count)); }, ${count})`,
    );
  const change = (selector) =>
    run(
      `await page.evaluate((selector) => { own.textContent += selector + ' { color: blue }'; }, '${selector}')`,
    );
  await fill(6);
  await run(preview('.item', { color: 'blue' }));
  await change('.item:nth-last-child(n + 2)');
  const five = await verify();
  assert.equal(five.ok, false, 'the last of six is still red');
  assert.match(five.missing[0], /^\.item color: rgb\(255, 0, 0\) instead of rgb\(0, 0, 255\)/);
  await change('.item');
  const six = await verify();
  assert.deepEqual([six.ok, six.checked, six.partly], [true, 1, undefined]);

  await start();
  await fill(80);
  await run(preview('.item', { color: 'blue', margin: 0 }));
  await change('.item');
  await run("await page.evaluate(() => { own.textContent += '.item { margin: 0 }'; })");
  const many = await verify();
  assert.deepEqual([many.ok, many.checked], [true, 2]);
  assert.deepEqual(many.partly, ['.item: only the first 50 of 80 elements']);
});

test('what another client tries out does not count as the source', async () => {
  const run = await start();
  const other = await new McpClient(b.port).connect();
  const tab = await run('return page.id');
  const color = () => run(`return ${valueOf('color')}`);
  await run(preview('.card', { color: 'blue' }));
  await other.run(preview('.card', { color: 'blue' }), { tab });
  const early = await run('return await page.css.verify()');
  assert.equal(early.ok, false);
  assert.match(early.missing[0], /^\.card color: rgb\(18, 52, 86\) instead of/);
  await run('await page.css.reset()');
  assert.equal(await color(), 'rgb(0, 0, 255)', 'the preview of the other one is still there');
  await other.run('await page.css.reset()', { tab });
  assert.equal(await color(), 'rgb(18, 52, 86)');
  await other.close();
});

test('what another client tries out does not change what a step is compared with', async () => {
  const run = await start();
  const other = await new McpClient(b.port).connect();
  const tab = await run('return page.id');
  await run(preview('.card', { color: 'blue' }));
  await other.run(preview('.card', { color: 'green' }), { tab });
  assert.equal(await run(`return ${valueOf('color')}`), 'rgb(0, 128, 0)', 'the last one wins');
  // Notes again what the page should look like, while the other one still has its colour on it.
  const { id } = await run(`return ${preview('.link', { color: 'teal' })}`);
  await run(preview('.row', { gap: 12 }));
  await run(`await page.css.reset('${id}')`);
  assert.equal(await run(`return ${valueOf('color')}`), 'rgb(0, 128, 0)', 'and is still there');
  await other.run('await page.css.reset()', { tab });
  const source = (color) =>
    original.replace('color: #123456', `color: ${color}`).replace('gap: 8px', 'gap: 12px');
  const verify = () =>
    run("await page.reload({ waitUntil: 'load' }); return await page.css.verify()");
  css = source('green');
  const green = await verify();
  assert.equal(green.ok, false);
  assert.match(green.missing[0], /^\.card color: rgb\(0, 128, 0\) instead of rgb\(0, 0, 255\)/);
  css = source('blue');
  const blue = await verify();
  assert.equal(blue.ok, true, JSON.stringify(blue));
  await other.close();
});

test('transitions are tried out and verified like all other styles', async () => {
  const run = await start();
  const reload = () => run("await page.reload({ waitUntil: 'load' })");
  const verify = () => run('return await page.css.verify()');
  const styles = { transition: 'color 0.3s ease', color: 'blue' };
  const tried = await run(`return ${preview('.card', styles)}`);
  assert.equal(tried.hadThisValueBefore, undefined);
  assert.match(tried.changed.join('\n'), /^\.card transition: 3s → color 0\.3s$/m);
  // The colour is that at the end, and not one on the way there.
  assert.match(tried.changed.join('\n'), /color: rgb\(18, 52, 86\) → rgb\(0, 0, 255\)$/m);
  const early = await verify();
  assert.equal(early.ok, false);
  assert.match(early.missing.join('\n'), /transition-duration: 3s instead of 0\.3s/);
  assert.match(early.missing.join('\n'), /color: rgb\(18, 52, 86\) instead of rgb\(0, 0, 255\)/);
  const moving = 'return await page.evaluate(() => document.getAnimations().length)';
  assert.equal(await run(moving), 0, 'nothing on the page moves because of that');
  css = original
    .replace('transition: all 3s', 'transition: color 0.3s ease')
    .replace('color: #123456', 'color: blue');
  await reload();
  const done = await verify();
  assert.deepEqual([done.ok, done.checked], [true, 2], JSON.stringify(done));

  // The same while another client tries out something.
  css = original;
  await reload();
  const other = await new McpClient(b.port).connect();
  const tab = await run('return page.id');
  await other.run(preview('.row', { gap: 20 }), { tab });
  await run(preview('.card', { transitionDuration: '2s' }));
  await other.run('await page.css.reset()', { tab });
  const wrong = await verify();
  assert.equal(wrong.ok, false);
  assert.match(wrong.missing[0], /transition-duration: 3s instead of 2s/);
  css = original.replace('transition: all 3s', 'transition: all 2s');
  await reload();
  assert.equal((await verify()).ok, true);
  await other.close();
});

test('inspect follows variables, and looks at parts and states of elements', async () => {
  const run = await start();
  const card = await run("return await page.inspect('#card', { props: 'padding' })");
  assert.deepEqual(card.styles, ['padding: 4px ← .card { padding: var(--gap) } (/app.css:2)']);
  assert.deepEqual(card.variables, ['--gap ← :root { --gap: 4px } (/app.css:1)']);
  const link = await run("return (await page.inspect('.link', { props: 'color' })).variables");
  assert.deepEqual(link, [
    '--brand ← :root { --brand: var(--blue) } (/app.css:1)',
    '--blue ← :root { --blue: #2468ac } (/app.css:1)',
  ]);
  const before = await run(
    "return (await page.inspect('#card', { pseudo: '::before', props: ['color', 'fontSize'] })).styles",
  );
  assert.match(
    before[0],
    /^color: rgb\(255, 0, 0\) ← \.card::before \{ color: red \} \(\/app\.css:3\)$/,
  );
  assert.match(before[1], /^font-size: 16px ← nothing/);
  const look = "(await page.inspect('#card', { state: 'hover', props: 'backgroundColor' })).styles";
  assert.deepEqual(await run(`return ${look}`), [
    'background-color: rgb(255, 255, 0) ← .card:hover { background: yellow } (/app.css:4)',
  ]);
  assert.equal(
    await run(`await ${look}; return ${valueOf('background-color')}`),
    'rgba(0, 0, 0, 0)',
  );
  await assert.rejects(
    run("await page.inspect('#card', { state: 'hovered' })"),
    /does not know the state/,
  );
  const item = await run("return await page.inspect('.row b >> nth=0')");
  assert.deepEqual(item.mistakes, ['.row > * { widht: 5px } (/app.css:7)']);
  // Styles that are tried out are not taken for the page's own.
  await run(preview('.card', { padding: 9 }));
  const tried = await run("return (await page.inspect('#card', { props: 'padding' })).styles");
  assert.match(
    tried[0],
    /^padding: 9px ← \.card \{ padding: 9px \} \(tried out with css\.preview\); overrides/,
  );
});

test('two elements are compared, also in different tabs', async () => {
  const run = await start();
  const same = await run("return await page.css.compare('.row b >> nth=0', '.row b >> nth=1')");
  assert.deepEqual(same.differences, []);
  const result =
    await run(`const other = await tabs.open('${b.site.origin}/compiled', { newTab: true });
    const result = await page.css.compare('#card', other.locator('.box')); await other.close(); return result`);
  assert.equal(result.elements, 'div#card.card | p.box');
  const line = (name) => result.differences.find((text) => text.startsWith(`${name}:`));
  assert.equal(
    line('padding'),
    'padding: 4px | 5px ← .card { padding: var(--gap) } (/app.css:2) | .box { padding: 5px } (/src/card.scss:87)',
  );
  assert.equal(line('width').split(' ← ')[1], '.card { width: 300px } (/app.css:2) | not set');
  assert.match(line('color'), /^color: rgb\(18, 52, 86\) \| rgb\(255, 0, 0\) ← /);
});

test('several variants are shown in one picture, and none of them stays', async () => {
  const run = await start();
  await run(preview('.card', { color: 'teal' }));
  const tab = await b.open('/page');
  const code = `return await page.css.variants('.card', { tight: { padding: 2 }, loose: { padding: 30, colour: 'red' } })`;
  const { text, images } = await b.mcp.call('run', { tab, code });
  assert.equal(images.length, 1);
  assert.match(text, /Note: image 1 shows the variants with their names/);
  const result = JSON.parse(/=> (.*)$/m.exec(text)[1]);
  assert.deepEqual(result.tight.changed, ['.card padding: 4px → 2px']);
  assert.deepEqual(result.loose.changed, ['.card padding: 4px → 30px']);
  assert.deepEqual(result.loose.invalid, ['colour: red']);
  // The page has what was tried out before, and nothing else.
  assert.deepEqual(await run(`return [${valueOf('padding-top')}, ${valueOf('color')}]`), [
    '4px',
    'rgb(0, 128, 128)',
  ]);
  assert.doesNotMatch(await run('return await page.css.export()'), /padding/);
  const bad = await b.mcp.call('run', {
    tab,
    code: "await page.css.variants({ good: '.card { top: 0 }', bad: '.nothing { top: 0 }' })",
  });
  assert.match(bad.text, /css\.variants "bad": No element matches/);
  assert.equal(
    await run('return await page.evaluate(() => document.adoptedStyleSheets.length)'),
    1,
  );
  assert.equal(
    await run(
      'return await page.evaluate(() => /data-mcp/.test(document.documentElement.outerHTML))',
    ),
    false,
  );
});

test('compiled styles lead to the source they were written in', async () => {
  const tab = await b.open('/compiled');
  const look = (selector) =>
    `(await page.inspect('${selector}', { props: ['color', 'padding'] })).styles`;
  const run = (code) => b.mcp.run(code, { tab });
  assert.deepEqual(await run(`return ${look('.box')}`), [
    'color: rgb(255, 0, 0) ← .box { color: red } (/src/card.scss:3)',
    'padding: 5px ← .box { padding: 5px } (/src/card.scss:87)',
  ]);
  const inline = await run(`return ${look('#inline')}`);
  assert.match(inline[0], /\(src\/inline\.scss:3\)$/);
  // Without a map, the place in a long line helps more than its number.
  const plain = await run(`return ${look('.plain')}`);
  assert.match(plain[0], /\(\/css\/plain\.css:1\)$/);
  assert.match(plain[1], /\(\/css\/plain\.css:1:\d{3,}\)$/);
  // The page must not send anybody to another computer.
  const started = Date.now();
  assert.match((await run(`return ${look('.broken')}`))[0], /\(\/css\/broken\.css:1\)$/);
  assert.ok(Date.now() - started < 1500);
});
