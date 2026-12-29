/** Images on a screen with two pixels per CSS pixel, such as those of most laptops. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from '../lib/setup.mjs';
import { workerOf } from '../lib/worker.mjs';

const b = useBrowser(
  12446,
  {
    // Marks at a known place, in the corner that is the farthest from it, and below the window.
    '/marks': `<!doctype html><title>Marks</title><meta name=viewport content="width=device-width">
      <style>body{margin:0;height:1500px;overflow-x:hidden}::-webkit-scrollbar{display:none}
      #near{position:absolute;left:50px;top:60px;width:100px;height:120px;background:#f00}
      #far{position:fixed;right:0;bottom:0;width:20px;height:20px;background:#00f}</style><div id=near></div><i id=far></i>`,
  },
  { args: ['--force-device-scale-factor=2'] },
);

/**
 * Find a colour in an image.
 * @param {number} tab Tab to work in.
 * @param {{data: string}} image Image of a tool result.
 * @param {'red' | 'blue'} colour Which one.
 * @returns {Promise<number[]>} Width and height of the image; left, top, right and bottom edge.
 */
const find = (tab, { data }, colour) =>
  b.mcp.run(
    `return page.evaluate(async ([data, channel]) => {
      const bitmap = await createImageBitmap(await (await fetch('data:image/jpeg;base64,' + data)).blob());
      const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
      context.drawImage(bitmap, 0, 0);
      const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
      const box = [Infinity, Infinity, 0, 0];
      for (let i = 0; i < pixels.length; i += 4) {
        const others = [0, 1, 2].filter((c) => c !== channel);
        if (pixels[i + channel] < 180 || others.some((c) => pixels[i + c] > 80)) continue;
        const [x, y] = [(i / 4) % bitmap.width, Math.floor(i / 4 / bitmap.width)];
        box.splice(0, 4, Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x + 1), Math.max(box[3], y + 1));
      }
      return [bitmap.width, bitmap.height, ...box];
    }, ${JSON.stringify([data, colour === 'red' ? 0 : 2])})`,
    { tab },
  );
/** Check numbers, which may be off by a pixel where one of the image shows parts of two. */
const near = (actual, expected, what) =>
  assert.ok(
    actual.every((value, i) => Math.abs(value - expected[i]) <= 1),
    `${what}: ${actual} instead of ${expected}`,
  );

test('images have one pixel per CSS pixel, whatever the zoom and the screen', async () => {
  const tab = await b.open('/marks');
  const inWorker = await workerOf(b.chrome);
  try {
    for (const zoom of [1, 1.25, 0.8])
      for (const size of [
        '',
        '{ width: 390, height: 800, mobile: true, scale: 1 }',
        '{ width: 390, height: 800, mobile: true, scale: 3 }',
        '{ width: 700, height: 500, scale: 3 }',
      ]) {
        await inWorker(`chrome.tabs.setZoom(${tab}, ${zoom})`);
        const code = `${size && `await page.setViewportSize(${size});`}
          await page.screenshot(); await page.screenshot({ selector: '#near' }); await page.screenshot({ fullPage: true });
          return page.evaluate(() => [innerWidth, innerHeight])`;
        const { text, images } = await b.mcp.call('run', { tab, code });
        const [width, height] = JSON.parse(text.split('=> ')[1]);
        const what = `zoom ${zoom} ${size}`;
        const box = [50, 60, 150, 180];
        near(await find(tab, images[0], 'red'), [width, height, ...box], what);
        const corner = [width - 20, height - 20, width, height];
        near(await find(tab, images[0], 'blue'), [width, height, ...corner], what);
        // Small elements are three times as large.
        near(await find(tab, images[1], 'red'), [300, 360, 0, 0, 300, 360], `${what} element`);
        near(await find(tab, images[2], 'red'), [width, 1500, ...box], `${what} whole page`);
      }
  } finally {
    await inWorker(`chrome.tabs.setZoom(${tab}, 0)`);
  }
});

test('a comparison names and ignores the right parts on any screen', async () => {
  const tab = await b.open('/marks');
  for (const scale of [1, 3]) {
    const code = `await page.setViewportSize({ width: 390, height: 800, mobile: true, scale: ${scale} });
      const paint = (colour) => page.evaluate((c) => { near.style.background = c; }, colour);
      await paint('red'); await page.visual.mark('before'); await paint('blue');
      const [all, rest] = [await page.visual.diff('before', { image: false }), await page.visual.diff('before', { image: false, ignore: '#near' })];
      return [all.regions, rest]`;
    const [regions, rest] = await b.mcp.run(code, { tab });
    const { element, ...box } = regions[0];
    assert.deepEqual(box, { x: 50, y: 60, width: 100, height: 120 }, `scale ${scale}`);
    assert.match(element, /id="near"/);
    assert.deepEqual(rest, { changedPercent: 0, regions: [] });
  }
});
