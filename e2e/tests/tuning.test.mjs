/** The way from a style that is tried out to the one in the source. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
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
const b = useBrowser(12452, {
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
