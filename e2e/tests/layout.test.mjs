/** Finding what is wrong with a layout, and comparing how a page looks. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from '../lib/setup.mjs';

const picture =
  "const c=document.createElement('canvas');c.width=c.height=100;c.getContext('2d').fillRect(0,0,50,50);for(const i of document.images)i.src=c.toDataURL()";
const b = useBrowser(12444, {
  '/bad': `<!doctype html><title>Bad</title><style>body{margin:0}.main{width:1460px}.main table{width:100%}.short{width:90px;overflow:hidden;white-space:nowrap}.low{height:20px;overflow:hidden}.cover{position:absolute;left:0;top:300px;width:200px;height:40px;background:#fcc}#save{position:absolute;left:10px;top:305px}</style>
    <div class=main><table><tr><td>wide</td></tr></table></div><div class=short>A text that is much too long</div>
    <div class=low><p>Line one<br>Line two<br>Line three</p></div><button id=save>Save</button><div class=cover></div><img style="width:200px;height:50px"><script>${picture}</script>`,
  // Everything here looks similar to a problem, and is meant to be like this.
  '/good': `<!doctype html><title>Good</title><style>body{margin:0}.bar{position:sticky;top:0;height:60px;background:#eee;z-index:2}.dots{width:90px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}.clamp{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;width:90px}.sr{position:absolute;width:1px;height:1px;overflow:hidden;white-space:nowrap}.sr2{position:absolute;clip:rect(0 0 0 0);overflow:hidden;width:30px;height:10px}.scroll{width:200px;overflow:auto}.wide{width:3000px}.slides{width:200px;overflow:hidden;display:flex}.slides>div{flex:0 0 200px}.head{width:200px;overflow:hidden}.off{position:absolute;left:-9999px}.switch{position:relative;display:inline-block;width:40px;height:20px}.switch input{opacity:0}.switch span{position:absolute;inset:0;background:#8cf}dialog{position:fixed}</style>
    <div class=bar>Bar</div><div style="height:30px"></div><button>Under the bar after scrolling</button>
    <div class=dots>A text that is much too long</div><div class=clamp>One two three four five six seven eight nine ten eleven</div>
    <span class=sr>Only for screen readers</span><a href="#" class=sr2>Skip to the content</a><a href="#" class=off>Off screen</a>
    <div class=scroll><div class=wide>Can be scrolled <button>Far away</button></div></div>
    <div class=slides><div>First slide</div><div>Second slide <button>Next</button></div></div>
    <div class=head><table class=wide><tr><th style="width:150px">Name of the first column</th><th>Second</th></tr></table></div>
    <label class=switch><input type=checkbox><span></span></label>
    <img style="width:60px"><img style="width:120px;height:40px;object-fit:cover"><div style="height:2000px"></div><script>${picture};scrollTo(0,70)</script>`,
  '/look': `<!doctype html><title>Look</title><style>body{font:16px sans-serif}@keyframes b{50%{opacity:0}}.blink{animation:b .3s infinite}.box{width:200px;height:60px;background:#8cf}</style><h1>Title</h1><p id=clock></p><div class=box>Box</div><p class=blink>blink</p><script>setInterval(()=>clock.textContent=Date.now(),20)</script>`,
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
  assert.equal(details[1], 'div.cover is on top of it');
  assert.match(details[2], /^\d+px of its width cannot be seen/);
  assert.match(details[3], /of its height cannot be seen, because div\.low is \d+×20px/);
  assert.equal(details[4], 'is 100×100 but shown as 200×50, too wide by 300%');
  assert.equal(report.problems[1].locator, "getByRole('button', { name: 'Save' })");
  const part = await b.mcp.run("return (await page.layout({ selector: '.low' })).problems.length", {
    tab: await b.open('/bad'),
  });
  assert.equal(part, 1);
});

test('layout does not complain about what pages do on purpose', async () => {
  const tab = await b.open('/good');
  await b.mcp.run("await page.waitForLoadState('load')", { tab });
  assert.deepEqual((await b.mcp.run('return await page.layout()', { tab })).problems, []);
  const phone = `await page.setViewportSize({ width: 390, height: 700, mobile: true }); return (await page.layout()).problems`;
  assert.deepEqual(await b.mcp.run(phone, { tab }), []);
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
