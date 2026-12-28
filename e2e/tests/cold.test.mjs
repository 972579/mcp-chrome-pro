import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from '../lib/setup.mjs';

const b = useBrowser(12418, {
  '/edge': `<title>Edge</title><style>button{position:fixed;width:14px;height:14px;padding:0}</style>
    <button id=corner style="right:2px;bottom:2px" onclick="hits++"></button><input id=low style="position:fixed;left:2px;bottom:2px;height:12px;border:0;padding:0">
    <script>window.hits=0;window.heights=new Set([innerHeight]);addEventListener('resize',()=>{heights.add(innerHeight);const end=performance.now()+25;while(performance.now()<end);})</script>`,
});

/** One small button in the corner of an iframe that keeps to the bottom of the window. */
const frame = useBrowser(12421, {
  '/frame': `<title>Frame</title><iframe id=f src="/inside" style="position:fixed;right:0;bottom:0;width:60px;height:30px;border:0"></iframe>
    <script>window.strays=0;window.heights=new Set([innerHeight]);addEventListener('click',()=>strays++);addEventListener('resize',()=>{heights.add(innerHeight);const end=performance.now()+25;while(performance.now()<end);})</script>`,
  '/inside': `<style>button{position:fixed;right:2px;bottom:2px;width:14px;height:14px;padding:0}</style><button onclick="this.dataset.hits=1+Number(this.dataset.hits??0)"></button>`,
});
const raw = useBrowser(12422, {
  '/raw': `<title>Raw</title><button id=top onclick="0">Top</button><button id=corner style="position:fixed;right:2px;bottom:2px;width:14px;height:14px;padding:0" onclick="hits++"></button>
    <script>window.hits=0;window.heights=new Set([innerHeight]);addEventListener('resize',()=>heights.add(innerHeight))</script>`,
});

// In the tab the user is looking at, Chrome's debugging bar takes about 170ms to slide in. The page
// shrinks meanwhile, so a position measured a moment ago can be wrong, above all
// on heavy pages that take a while to lay out again (the busy resize handler stands for those). A bar that is already up does not
// move anything, so each test needs a browser whose bar has been gone for a while.
test('clicks hit their target while the debugging bar slides in', async () => {
  const tab = await b.open('/edge');
  await b.mcp.call('tabs', { action: 'activate', tab });
  const code = `for (let i = 0; i < 20; i++) await page.click('#corner');
    await page.fill('#low', 'text');
    return await page.evaluate(() => [hits, document.getElementById('low').value, heights.size])`;
  const [hits, value, heights] = await b.mcp.run(code, { tab });
  assert.equal(hits, 20);
  assert.equal(value, 'text');
  if (process.env.HEADED)
    assert.ok(heights > 1, 'the bar did not resize the page, so this proves nothing');
});

// A click that misses an iframe is not seen inside it, so these have to wait for the bar.
test('clicks in an iframe hit their target while the debugging bar slides in', async () => {
  const tab = await frame.open('/frame');
  await frame.mcp.call('tabs', { action: 'activate', tab });
  const code = `const button = page.frameLocator('#f').locator('button');
    let clicks = 0;
    for (const end = Date.now() + 400; Date.now() < end; clicks++) await button.click();
    return [clicks, Number(await button.getAttribute('data-hits')), ...await page.evaluate(() => [strays, heights.size])]`;
  const [clicks, hits, strays, heights] = await frame.mcp.run(code, { tab });
  assert.ok(clicks > 0);
  assert.deepEqual([hits, strays], [clicks, 0]);
  if (process.env.HEADED)
    assert.ok(heights > 1, 'the bar did not resize the page, so this proves nothing');
});

test('positions that a script measures after a click stay valid', async () => {
  const tab = await raw.open('/raw');
  await raw.mcp.call('tabs', { action: 'activate', tab });
  const code = `await page.click('#top');
    const { x, y, width, height } = await page.locator('#corner').boundingBox();
    await page.waitForTimeout(300);
    await page.mouse.click(x + width / 2, y + height / 2);
    return await page.evaluate(() => [hits, heights.size])`;
  const [hits, heights] = await raw.mcp.run(code, { tab });
  assert.equal(hits, 1);
  if (process.env.HEADED)
    assert.ok(heights > 1, 'the bar did not resize the page, so this proves nothing');
});
