/**
 * The way that page.help("styling") describes, from measuring to the proof that the source does it,
 * on pages of different kinds. The "source" is what the server sends, and the test edits it.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transform } from 'esbuild';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';

/** The source of each kind of page, which the tests change. */
const sources = {};
const original = `.bar { display: flex; gap: 8px; align-items: center }
.bar .save {
  margin-left: 4px;
  height: 30px;
}
.bar > * { padding: 2px 8px }`;
const bar = '<div class=bar><b>Name</b><input><button class=save>Save</button></div>';
const html = (title, body) => `<!doctype html><title>${title}</title>${body}`;
const cssOf = (kind) => (_url, _request, response) => {
  response.setHeader('content-type', 'text/css');
  response.setHeader('cache-control', 'no-store');
  response.end(sources[kind]);
};
const link = (kind) => `<link rel=stylesheet href="/${kind}.css">`;
const b = useBrowser(12454, {
  '/plain': html('Plain', link('plain') + bar),
  '/plain.css': cssOf('plain'),
  '/compiled': html('Compiled', link('compiled') + bar),
  '/compiled.css': async (_url, _request, response) => {
    response.setHeader('content-type', 'text/css');
    response.setHeader('cache-control', 'no-store');
    const options = { loader: 'css', minify: true, sourcemap: 'external' };
    const { code, map } = await transform(sources.compiled, {
      ...options,
      sourcefile: 'src/bar.scss',
    });
    const data = Buffer.from(map).toString('base64');
    response.end(`${code}\n/*# sourceMappingURL=data:application/json;base64,${data} */`);
  },
  '/shadow': (_url, _request, response) =>
    response.end(
      html(
        'Shadow',
        `<x-bar></x-bar><script>document.querySelector('x-bar').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(`<style>\n${sources.shadow}</style>${bar}`)}</script>`,
      ),
    ),
  '/frame': html('Frame', '<iframe id=f src="/framed" width=600 height=100></iframe>'),
  '/framed': html('Framed', link('frame') + bar),
  '/frame.css': cssOf('frame'),
  '/strict': (_url, _request, response) => {
    response.setHeader('content-security-policy', "default-src 'self'; style-src 'self'");
    response.end(html('Strict', link('strict') + bar));
  },
  '/strict.css': cssOf('strict'),
});

/** Kinds of pages, with where the rule for the button is written. */
const kinds = {
  plain: '/plain.css:3',
  compiled: '/src/bar.scss:3',
  shadow: '<style> in /shadow:4',
  frame: '/frame.css:3',
  strict: '/strict.css:3',
};
for (const [kind, place] of Object.entries(kinds))
  test(`from a wrong gap to the changed source: ${kind}`, { concurrency: true }, async () => {
    sources[kind] = original;
    const mcp = await new McpClient(b.port).connect();
    const { text } = await mcp.call('tabs', { action: 'open', url: `${b.site.origin}/${kind}` });
    const tab = Number(/\[tab (\d+)\]/.exec(text)[1]);
    const run = (code) => mcp.run(code, { tab });
    const inside = kind === 'frame' ? "page.frameLocator('#f')" : 'page';
    const last = kind === 'frame' ? ", { frame: '#f' }" : '';

    // A tab counts as open before its style sheets are there, and the compiled one takes a moment.
    await run("await page.waitForLoadState('load')");

    // Look, and find out why.
    const measured = await run(`return await page.measure(${inside}.locator('.bar > *'))`);
    assert.match(measured.together[0], /^a row with gaps of 8, 12px$/);
    const why = await run(
      `return await ${inside}.locator('.save').inspect({ props: ['marginLeft', 'height'] })`,
    );
    assert.equal(why.styles[0], `margin-left: 4px ← .bar .save { margin-left: 4px } (${place})`);
    assert.equal(why.parents[0].split(' ')[0], 'div.bar');

    // Try, more than once.
    await run("await page.visual.mark('before')");
    for (const marginLeft of [2, 1, 0])
      await run(
        `await page.css.preview('.bar .save', ${JSON.stringify({ marginLeft, height: 26 })}${last})`,
      );
    const even = await run(`return await page.measure(${inside}.locator('.bar > *'))`);
    assert.match(even.together[0], /^a row with gaps of 8px$/);
    const css = await run('return await page.css.export()');
    assert.equal(css.match(/margin-left/g).length, 2, css);
    assert.ok(
      css.includes(`margin-left: 0; /* replaces .bar .save { margin-left: 4px } (${place}) */`),
      css,
    );

    // Change the source, load the page again, and see that the source does it.
    sources[kind] = original.replace('margin-left: 4px', 'margin-left: 0');
    await run("await page.reload({ waitUntil: 'load' })");
    const half = await run('return await page.css.verify()');
    assert.equal(half.ok, false);
    assert.equal(half.missing.length, 1, JSON.stringify(half));
    assert.match(half.missing[0], /height: 30px instead of 26px ← \.bar \.save \{ height: 30px \}/);
    sources[kind] = sources[kind].replace('height: 30px', 'height: 26px');
    await run("await page.reload({ waitUntil: 'load' })");
    assert.equal((await run('return await page.css.verify()')).ok, true);
    const { regions } = await run("return await page.visual.diff('before')");
    assert.ok(regions.length >= 1);
    await mcp.close();
  });
