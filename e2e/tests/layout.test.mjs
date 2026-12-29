/** Finding what is wrong with a layout, and comparing how a page looks. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from '../lib/setup.mjs';

const picture =
  "const c=document.createElement('canvas');c.width=c.height=100;c.getContext('2d').fillRect(0,0,50,50);for(const i of document.images)i.src=c.toDataURL()";
/** Styles and content of a page with one problem of each kind. */
const bad = [
  `.main{width:1460px}.main table{width:100%}.short{width:90px;overflow:hidden;white-space:nowrap}.low{height:20px;overflow:hidden}.cover{position:absolute;left:0;top:300px;width:200px;height:40px;background:#fcc}#save{position:absolute;left:10px;top:305px}`,
  `<div class=main><table><tr><td>wide</td></tr></table></div><div class=short>A text that is much too long</div>
    <div class=low><p>Line one<br>Line two<br>Line three</p></div><button id=save>Save</button><div class=cover></div>`,
];
/** The same for a page on which everything looks similar to a problem, and is meant to be like this. */
const good = [
  `.bar{position:sticky;top:0;height:60px;background:#eee;z-index:2}.dots{width:90px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}.clamp{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;width:90px}.sr{position:absolute;width:1px;height:1px;overflow:hidden;white-space:nowrap}.sr2{position:absolute;clip:rect(0 0 0 0);overflow:hidden;width:30px;height:10px}.scroll{width:200px;overflow:auto}.wide{width:3000px}.slides{width:200px;overflow:hidden;display:flex}.slides>div{flex:0 0 200px}.head{width:200px;overflow:hidden}.off{position:absolute;left:-9999px}.switch{position:relative;display:inline-block;width:40px;height:20px}.switch input{opacity:0}.switch span{position:absolute;inset:0;background:#8cf}dialog{position:fixed}
  .pull{width:100px;height:20px}.pull div{margin-right:-10px;height:20px}.menu{position:relative;height:20px}.menu ul{position:absolute;top:0;margin:0;padding:0;background:#fff}.cards{display:flex;width:200px}.cards div{flex:1 1 150px;min-width:0}
  .stack{display:grid}.stack>*{grid-area:1/1}.stack>:first-child{opacity:0}.float div{float:left;width:50px;height:30px}.badge{position:relative;width:60px;height:20px}.badge i{position:absolute;top:-8px;right:-8px}
  .strip{width:200px;overflow:hidden}.track{display:flex;width:200px;background:#eee}.track>*{flex:0 0 200px}.quiet{height:10px;width:80px}.quiet div{height:16px;margin-bottom:20px}
  .select{position:relative;width:120px;height:24px;border:1px solid}.select input{width:100px}.select span{position:absolute;left:4px;top:3px;width:100px}.pop{position:absolute;z-index:1002;top:20px;left:200px;width:150px;height:60px;background:#fff}
  .long{width:120px}.tight{line-height:1;height:14px}.moved{width:80px;height:20px}.moved p{transform:translateX(30px);margin:0;width:80px}`,
  `<div class=bar>Bar</div><div style="height:30px"></div><button>Under the bar after scrolling</button>
    <div class=dots>A text that is much too long</div><div class=clamp>One two three four five six seven eight nine ten eleven</div>
    <span class=sr>Only for screen readers</span><a href="#" class=sr2>Skip to the content</a><a href="#" class=off>Off screen</a>
    <div class=scroll><div class=wide>Can be scrolled <button>Far away</button></div></div>
    <div class=slides><div>First slide</div><div>Second slide <button>Next</button></div></div>
    <div class=head><table class=wide><tr><th style="width:150px">Name of the first column</th><th>Second</th></tr></table></div>
    <label class=switch><input type=checkbox><span></span></label>
    <div class=pull><div></div></div><div class=menu>Text below the menu<ul><li>Menu entry</li></ul></div><div class=cards><div>One</div><div>Two</div></div>
    <div class=stack><p>Slide one</p><p>Slide two</p></div><div class=float><div></div><div></div></div><br><div class=badge>Inbox<i>3</i></div>
    <input class=long value="https://example.com/a/very/long/address/that/never/fits/into/a/field"><div class=tight>Tight <b>line</b></div><div class=moved><p>Moved</p></div>
    <div class=strip><div class=track><div>Slide A</div><div>Slide B</div></div></div><div class=quiet><div></div></div><details><summary>More</summary><div style="height:900px">Folded</div></details>
    <div class=select><input><span>Choose</span></div><div class=pop>Popup</div>
    <div style="height:2000px"></div>`,
];
/** A page whose content is all in a component. Texts and controls can be put into it from outside. */
const inComponent = ([css, body], outside = '') =>
  `<!doctype html><title>Component</title><style>body{margin:0}</style><x-app>${outside}</x-app><template><style>${css}</style>${body}</template>
  <script>document.querySelector('x-app').attachShadow({ mode: 'open' }).append(document.querySelector('template').content)</script>`;
/** Things that do not fit, one of each kind. */
const misfits = `<!doctype html><title>Misfits</title><style>body{margin:0;font:14px/20px sans-serif}.box{width:200px;height:40px;background:#eee}
  .tall{height:90px;background:#fcc}.name{width:60px;background:#cfc}.row{display:flex;width:300px}.row>*{height:20px}.icon{width:120px;background:#ccf}.text{flex:1 0 220px}
  .date{width:150px;box-sizing:border-box}.over{position:relative;height:40px}.over span{position:absolute;top:5px;left:5px}
  .trap{position:relative;z-index:1}.trap button{position:relative;z-index:99}.lid{position:relative;z-index:2;margin-top:-20px;height:30px;background:#ffc;width:100px}</style>
  <div class=box><div class=tall>Tall</div></div><p style="margin:60px 0 0"></p><div class=name>Unbreakablelongname</div>
  <div class=row><div class=icon>Icon</div><div class=text>Text</div></div>
  <input class=date readonly value="2027-11-01 to 2027-12-31 "><div class=over><span>First text here</span><span>Second one here</span></div>
  <div class=trap><button>Under</button></div><div class=lid></div>`;
/** Rows of which one is not in order. */
const rows = `<!doctype html><title>Rows</title><style>body{margin:0}.row{display:flex;gap:8px;padding:10px}.row>*{width:50px;height:20px;background:#ccc}</style>
  <div class=row id=even><i></i><i></i><i></i></div><div class=row id=gaps><i></i><i></i><i style="margin-left:4px"></i></div>
  <div class=row id=slip style="align-items:flex-start"><b style="height:24px"></b><i style="margin-top:3px;height:14px"></i></div>
  <iframe id=f src="/inner" style="border:2px solid;margin:10px"></iframe>`;
const b = useBrowser(12444, {
  '/misfits': misfits,
  '/rows': rows,
  '/inner':
    '<style>body{margin:0}</style><button style="margin:5px;width:40px;height:20px"></button>',
  '/shrinks':
    '<!doctype html><meta name=viewport content="width=device-width"><title>Shrinks</title><style>body{margin:0}.wide{width:700px;height:10px}</style><div class=wide></div>',
  '/bad': `<!doctype html><title>Bad</title><style>body{margin:0}${bad[0]}</style>${bad[1]}<img style="width:200px;height:50px"><script>${picture}</script>`,
  '/bad-parts': inComponent(bad),
  '/slotted': inComponent(
    ['.box{width:80px;overflow:hidden;white-space:nowrap}', '<div class=box><slot></slot></div>'],
    '<b>A text from outside that is much too long</b>',
  ),
  '/bad-rtl': `<!doctype html><html dir=rtl><title>RTL</title><style>body{margin:0}</style><div class=main style="width:1460px"><p style="width:1460px">רחב</p></div>`,
  '/good': `<!doctype html><title>Good</title><style>body{margin:0}${good[0]}</style>${good[1]}<img style="width:60px"><img style="width:120px;height:40px;object-fit:cover"><script>${picture};scrollTo(0,70)</script>`,
  '/good-parts': inComponent(good),
  '/good-rtl': `<!doctype html><html dir=rtl><title>RTL</title><style>body{margin:0}${good[0].replaceAll('left:', 'right:')}</style>${good[1]}`,
  '/slow-picture':
    '<!doctype html><title>Slow picture</title><img src="/picture.svg" width=300 height=200>',
  '/picture.svg': (_url, _request, response) =>
    setTimeout(() => {
      response.setHeader('content-type', 'image/svg+xml');
      response.setHeader('cache-control', 'no-store');
      response.end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"><rect width="30" height="20" fill="red"/></svg>',
      );
    }, 700),
  '/never': () => undefined,
  '/look': `<!doctype html><title>Look</title><style>body{font:16px sans-serif}@keyframes b{50%{opacity:0}}.blink{animation:b .3s infinite}h1,p{height:40px;margin:0}.box{width:200px;height:60px;background:#8cf}</style><h1>Title</h1><p id=clock></p><div class=box>Box</div><p class=blink>blink</p><script>setInterval(()=>clock.textContent=Date.now(),20)</script>`,
});

test('a comparison waits for pictures that are still loading', async () => {
  const tab = await b.open('/slow-picture');
  await b.mcp.run("await page.waitForLoadState('load'); await page.visual.mark('before')", { tab });
  const again = `await page.goto('${b.site.origin}/slow-picture', { waitUntil: 'domcontentloaded' }); return await page.visual.diff('before')`;
  const { changedPercent } = await b.mcp.run(again, { tab });
  assert.equal(changedPercent, 0);
  // One that never comes does not hold it up for long.
  const never =
    "await page.evaluate(() => { new Image(); document.images[0].src = '/never' }); const start = Date.now(); await page.visual.mark('never'); return Date.now() - start";
  const { text } = await b.mcp.call('run', { tab, code: never });
  assert.ok(Number(/=> (\d+)/.exec(text)[1]) < 3500, text);
  assert.match(text, /Note: 1 image had not loaded/);
});

test('layout names what is wrong and where', async () => {
  const report = await b.mcp.run('return await page.layout()', { tab: await b.open('/bad') });
  assert.equal(report.page.width, 1460);
  assert.deepEqual(
    report.problems.map(({ problem, element }) => [problem, element]),
    [
      ['overflow', 'div.main'],
      ['covered', 'button#save'],
      ['cut text', 'div.short'],
      ['cut text', 'p'],
      ['distorted image', 'img'],
    ],
  );
  const details = report.problems.map(({ detail }) => detail);
  assert.match(details[0], /to the right of the \d+px wide page and is 1460px wide; table in it/);
  assert.equal(details[1], 'div.cover is on top of it (it comes later in the document)');
  assert.match(details[2], /^\d+px of its width cannot be seen/);
  assert.match(details[3], /of its height cannot be seen, because div\.low is \d+×20px/);
  assert.equal(details[4], 'is 100×100 but shown as 200×50, too wide by 300%');
  assert.equal(report.problems[1].locator, "getByRole('button', { name: 'Save' })");
  const part = await b.mcp.run("return (await page.layout({ selector: '.low' })).problems.length", {
    tab: await b.open('/bad'),
  });
  assert.equal(part, 1);
});

test('layout finds what does not fit, and says why something is on top', async () => {
  const tab = await b.open('/misfits');
  const { problems } = await b.mcp.run('return await page.layout()', { tab });
  const found = Object.fromEntries(problems.map((p) => [`${p.problem} ${p.element}`, p.detail]));
  assert.match(
    found['sticks out div.tall'],
    /^it is 50px at the bottom larger than div\.box around it \(200×40px\)/,
  );
  assert.match(
    found['sticks out div.name'],
    /^its text sticks out by \d+px \(\d+px of text in a box of 60px\)$/,
  );
  assert.match(
    found['squeezed div.icon'],
    /^it should be 120px wide and is 80px, because div\.row has no room/,
  );
  assert.match(found['cut text input.date'], /^its value needs \d+px and it shows \d+px$/);
  assert.match(found['overlapping texts span'], /^it is printed on the text of span/);
  assert.match(
    found['covered button'],
    /^div\.lid is on top of it \(its z-index: 99 counts only inside div\.trap, which has z-index: 1 and is below div\.lid: z-index 2 against 1\)$/,
  );
  assert.equal(problems.length, 6, JSON.stringify(problems, null, 1));
});

test('rows are looked at closely where somebody asks for them', async () => {
  const tab = await b.open('/rows');
  const run = (code) => b.mcp.run(code, { tab });
  assert.deepEqual((await run('return await page.layout()')).problems, []);
  const look = async (selector) =>
    (await run(`return await page.layout({ selector: '${selector}' })`)).problems.map(
      ({ problem, detail }) => `${problem}: ${detail}`,
    );
  assert.deepEqual(await look('#even'), []);
  assert.deepEqual(await look('#gaps'), [
    'uneven gaps: the gaps between its 3 i elements are 8, 12px',
  ]);
  assert.match(
    (await look('#slip'))[0],
    /^not aligned: .*tops \(3px apart\).*middles \(2px\).*bottoms \(7px\)/,
  );
  const gaps = await run("return await page.measure('#gaps > *')");
  assert.deepEqual(gaps.together, [
    'a row with gaps of 8, 12px',
    'all 50px in width',
    'all 20px in height',
  ]);
  assert.deepEqual(gaps.relations, [
    'i → i: 8px to the right; tops, middles, bottoms in line',
    'i → i: 12px to the right; tops, middles, bottoms in line',
  ]);
  // What is in an iframe is measured from the corner of the page.
  const inner = await run(
    "return await page.measure('#f', page.frameLocator('#f').locator('button'))",
  );
  assert.match(
    inner.relations[0],
    /^iframe#f → button: inside of it, with top 7, right [\d.]+, bottom [\d.]+, left 7 between/,
  );
});

test('several window sizes are looked at in one call, and the window is as before', async () => {
  const tab = await b.open('/shrinks');
  const code = `const size = () => page.evaluate(() => innerWidth); const before = await size();
    const report = await page.layout({ widths: [390, 1000] });
    await page.setViewportSize({ width: 500, height: 400 }); await page.layout({ widths: [600] });
    return [Object.entries(report).map(([width, { problems }]) => [width, problems.length]), await size(), before]`;
  const [report, own, before] = await b.mcp.run(code, { tab });
  assert.deepEqual(report, [
    ['390', 1],
    ['1000', 0],
  ]);
  assert.equal(own, 500, 'the size that the script has set');
  assert.equal(await b.mcp.run('return await page.evaluate(() => innerWidth)', { tab }), before);
});

test('a tab in the background has its size back after a look at others', async () => {
  // Nothing but the look itself touches the page. Chrome does not tell a hidden page of its size.
  const tab = await b.open('/shrinks');
  const code = `const size = () => page.evaluate(() => [innerWidth, innerHeight, window.drawn]); const before = await size();
    await page.evaluate(() => { window.drawn = []; addEventListener('resize', () => requestAnimationFrame(() => drawn.push(innerWidth))); });
    await page.layout({ widths: [390, 1000], mobile: false }); return [before.slice(0, 2), await size()]`;
  const [before, [width, height, drawn]] = await b.mcp.run(code, { tab });
  assert.deepEqual([width, height], before);
  // Its own size may come first, late from the test before, and 390 once more at the end.
  const others = drawn.filter((drawnWidth) => drawnWidth !== width);
  assert.deepEqual(others.slice(0, 2), [390, 1000], 'the page arranges itself for each size');
  const later = 'return await page.evaluate(() => [innerWidth, innerHeight])';
  assert.deepEqual(await b.mcp.run(later, { tab }), before);
});

test('a size that is changed while a picture is taken stays, and the window has its own back', async () => {
  // Chrome gives the page its size from before the picture again when the picture is done.
  const tab = await b.open('/look');
  const width = 'page.evaluate(() => innerWidth)';
  const before = await b.mcp.run(`return await ${width}`, { tab });
  const code = `await page.setViewportSize({ width: 500, height: 600 });
    const pictures = [page.screenshot(), page.screenshot({ selector: '.box' })];
    await page.setViewportSize({ width: 800, height: 600 }); await Promise.all(pictures);
    const changed = await ${width}; page.screenshot().catch(() => undefined); await page.setViewportSize(null);
    await page.waitForTimeout(300); return [changed, await ${width}]`;
  assert.deepEqual(await b.mcp.run(code, { tab }), [800, before]);
  // The same when nobody waits for the picture any more.
  for (const pause of [0, 5, 10, 20]) {
    const id = `picture-${pause}`;
    const shot = `await page.setViewportSize({ width: 500, height: 600 }); await page.screenshot()`;
    const calling = b.mcp.post({
      id,
      method: 'tools/call',
      params: { name: 'run', arguments: { tab, code: shot } },
    });
    await new Promise((resolve) => setTimeout(resolve, 15 + pause));
    await b.mcp.post({ method: 'notifications/cancelled', params: { requestId: id } });
    await calling.catch(() => undefined);
    assert.equal(await b.mcp.run(`return await ${width}`, { tab }), before, `after ${pause} ms`);
  }
});

test('layout looks into components, and at what is put into them', async () => {
  const look = async (page) =>
    (await b.mcp.run('return await page.layout()', { tab: await b.open(page) })).problems;
  const inside = await look('/bad-parts');
  assert.deepEqual(
    inside.map(({ problem, element }) => [problem, element]),
    [
      ['overflow', 'div.main'],
      ['covered', 'button#save'],
      ['cut text', 'div.short'],
      ['cut text', 'p'],
    ],
  );
  assert.match(inside[1].detail, /^div\.cover is on top of it/);
  const [text, ...rest] = await look('/slotted');
  assert.deepEqual([text.problem, text.element, rest], ['cut text', 'b', []]);
  assert.match(text.detail, /because div\.box is 80×/);
});

test('layout knows to which side a page grows', async () => {
  const tab = await b.open('/bad-rtl');
  const { problems } = await b.mcp.run('return await page.layout()', { tab });
  assert.equal(problems.length, 1);
  assert.match(
    problems[0].detail,
    /^ends \d+px to the left of the \d+px wide page and is 1460px wide/,
  );
});

test('layout does not complain about what pages do on purpose', async () => {
  for (const page of ['/good', '/good-parts', '/good-rtl']) {
    const tab = await b.open(page);
    await b.mcp.run("await page.waitForLoadState('load')", { tab });
    const { problems } = await b.mcp.run('return await page.layout()', { tab });
    assert.deepEqual(problems, [], page);
    const phone = `await page.setViewportSize({ width: 390, height: 700, mobile: true }); return (await page.layout()).problems`;
    assert.deepEqual(await b.mcp.run(phone, { tab }), [], page);
  }
});

test('a page is compared with how it looked in an earlier run', async () => {
  const tab = await b.open('/look');
  const ignore = "{ ignore: '#clock' }";
  await b.mcp.run("await page.visual.mark('before')", { tab });
  const same = await b.mcp.call('run', {
    tab,
    code: `return await page.visual.diff('before', ${ignore})`,
  });
  assert.match(same.text, /=> \{"changedPercent":0,"regions":\[\]\}/);
  assert.equal(same.images.length, 0);
  const change = `await page.css.preview('.box', { width: 260, background: 'tomato' });`;
  const { text, images } = await b.mcp.call('run', {
    tab,
    code: `${change} return await page.visual.diff('before', ${ignore})`,
  });
  assert.equal(images.length, 1);
  assert.match(text, /Note: image 1 shows "before" on the left and now on the right/);
  const { changedPercent, regions } = JSON.parse(/^=> (.*)$/m.exec(text)[1]);
  assert.ok(changedPercent > 0.5, `${changedPercent}`);
  assert.equal(regions.length, 1);
  assert.deepEqual([regions[0].width, regions[0].height], [260, 60]);
  assert.match(regions[0].element, /class="box"/);
  const back = `await page.css.reset(); const all = await page.visual.diff('before', { image: false });
    await page.visual.mark('box', { selector: '.box' }); await page.css.preview('.box', { height: 80 });
    return [all.regions.map((r) => r.element.slice(0, 12)), (await page.visual.diff('box')).size]`;
  assert.deepEqual(await b.mcp.run(back, { tab }), [['<p id="clock'], '200×60 → 200×80']);
  const { text: missing } = await b.mcp.call('run', { tab, code: "await page.visual.diff('no')" });
  assert.match(missing, /no picture "no" of this tab, only "before", "box"/);
});
