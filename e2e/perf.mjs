/**
 * Measures how fast the browser is operated: times in milliseconds, and how often the extension
 * goes into the page or talks to the debugger. Counts are the same on every computer, times are not,
 * so compare two builds in one go on the same one.
 *
 * Usage: node e2e/perf.mjs [--base <folder>] [--only <regexp>] [--json <file>]
 *   `--base` is a folder with the `bridge` (dist and package.json) and `extension` (unpacked) of an
 *   older build. Each scenario then runs with both, one right after the other. HEADED=1 shows the
 *   browser, which is needed to see what the debugging bar costs.
 *
 * The build that comes second is about half a millisecond slower in each call, also when both are the
 * same. To judge differences as small as that, compare a build with a copy of itself first.
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { launch } from './lib/chrome.mjs';
import { countCalls } from './lib/counters.mjs';
import { McpClient } from './lib/mcp.mjs';
import { startSite } from './lib/site.mjs';

const { values: options } = parseArgs({
  options: { base: { type: 'string' }, only: { type: 'string' }, json: { type: 'string' } },
});
const HEADED = !!process.env.HEADED;
const page = (title, body) => `<!doctype html><title>${title}</title>${body}`;
const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));

const site = await startSite({
  '/cold': page(
    'Cold',
    '<button id=go onclick="out.textContent=\'done\'">Go</button><p id=out></p>',
  ),
  // The element comes 85 ms after the click, which is between two looks at growing distances.
  '/late': page(
    'Late',
    `<button id=go>Go</button><p id=out></p><script>go.onclick=()=>{out.innerHTML='';window.at=0;setTimeout(()=>{out.innerHTML='<b id=late>x</b>';window.at=performance.timeOrigin+performance.now()},85)}</script>`,
  ),
  '/frames': page(
    'Frames',
    times(16, (i) => `<iframe src="/inner?${i}" width=90 height=40></iframe>`).join(''),
  ),
  '/inner': (url, _request, response) =>
    response.end(page('Inner', `<button>In ${url.search.slice(1)}</button>`)),
  // Iframes whose document has started but never comes to an end do not run any script. Chrome opens
  // only six connections to a site at a time, so they come from two.
  '/dead-frames': (url, request, response) => {
    const other = `http://localhost:${request.socket.localPort}`;
    const frames = times(10, (i) => `<iframe src="${i % 2 ? other : ''}/dead?${i}"></iframe>`);
    response.end(page('Dead frames', `<button>Here</button>${frames.join('')}`));
  },
  '/large': page(
    'Large',
    `<table>${times(3000, (r) => `<tr>${times(10, (c) => `<td><div>r${r}c${c}</div></td>`).join('')}</tr>`).join('')}</table>`,
  ),
  '/dead': (_url, _request, response) => response.flushHeaders(),
  '/read': (url, _request, response) =>
    setTimeout(() => response.end(page(`Read ${url.search}`, '<h1>Text</h1>')), 200),
});

/** Median of some numbers. */
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
/** Statistics of times in milliseconds. */
const summary = (list) => ({
  median: Number(median(list).toFixed(1)),
  max: Number(Math.max(...list).toFixed(1)),
  n: list.length,
});
/** Time one step. @returns {Promise<[number, any]>} Milliseconds and result. */
const timed = async (step) => {
  const start = performance.now();
  const value = await step();
  return [performance.now() - start, value];
};

/** Start one build. @param {string} [build] Folder of an older one. @param {number} port MCP port. */
async function start(build, port) {
  const chrome = await launch({ port, build });
  const mcp = await new McpClient(port).connect();
  const open = async (path) => {
    const { text } = await mcp.call('tabs', { action: 'open', url: site.origin + path });
    return Number(/\[tab (\d+)\]/.exec(text)[1]);
  };
  return { chrome, mcp, open };
}

/** Scenarios that share a browser. Each returns what it measured. */
const scenarios = {
  async click({ mcp, open }) {
    const tab = await open('/cold');
    const code = "await page.click('#go'); return await page.textContent('#out')";
    await mcp.run(code, { tab });
    const list = [];
    for (let i = 0; i < 30; i += 1) list.push((await timed(() => mcp.run(code, { tab })))[0]);
    return summary(list);
  },
  /** The first step on a document, which has no engine yet. */
  async firstStep({ mcp }) {
    const lists = { click: [], evaluate: [] };
    const codes = {
      click: "await page.click('#go'); return await page.textContent('#out')",
      evaluate: "return await page.evaluate(() => 'done')",
    };
    for (let i = 0; i < 12; i += 1)
      for (const [name, code] of Object.entries(codes)) {
        const url = `${site.origin}/cold?${name}${i}`;
        const { text } = await mcp.call('tabs', { action: 'open', url, newTab: true });
        const tab = Number(/\[tab (\d+)\]/.exec(text)[1]);
        const [ms, value] = await timed(() => mcp.run(code, { tab }));
        if (value !== 'done') throw new Error(value);
        lists[name].push(ms);
        await mcp.call('tabs', { action: 'close', tab });
      }
    return { click: summary(lists.click), evaluate: summary(lists.evaluate) };
  },
  async fill({ mcp, open }) {
    const tab = await open('/form');
    const list = [];
    for (let i = 0; i < 30; i += 1) {
      const code = `await page.fill('#i0', 'v${i}'); return await page.inputValue('#i0')`;
      list.push((await timed(() => mcp.run(code, { tab })))[0]);
    }
    return summary(list.slice(1));
  },
  async form({ mcp, open }) {
    const tab = await open('/form');
    const code = `await page.reload();
      for (let i = 0; i < 8; i++) await page.fill('#i' + i, 'value ' + i);
      await page.selectOption('#s', 'b'); await page.check('#c'); await page.click('#go');
      return await page.textContent('#ok')`;
    const list = [];
    for (let i = 0; i < 10; i += 1) list.push((await timed(() => mcp.run(code, { tab })))[0]);
    return summary(list);
  },
  async list({ mcp, open }) {
    const tab = await open('/list');
    const code = `await page.reload(); const rows = [];
      for (let p = 1; p <= 10; p++) {
        await page.waitForFunction((n) => document.getElementById('pg').textContent === 'page ' + n, p);
        rows.push(...(await page.locator('#t tr').allInnerTexts()));
        if (p < 10) await page.click('#next');
      }
      return rows.length`;
    const list = [];
    for (let i = 0; i < 8; i += 1) {
      const [ms, rows] = await timed(() => mcp.run(code, { tab }));
      if (rows !== 200) throw new Error(`${rows} rows`);
      list.push(ms);
    }
    return summary(list);
  },
  /** Time from the moment an element is there until the script goes on. */
  async lateElement({ mcp, open }) {
    const tab = await open('/late');
    const result = {};
    for (const [name, wait] of Object.entries({
      waitFor: "await page.locator('#late').waitFor();",
      expect: "await expect(page.locator('#late')).toBeVisible();",
      waitForFunction: "await page.waitForFunction(() => document.getElementById('late'));",
    })) {
      const list = await mcp.run(
        `const list = []; for (let i = 0; i < 20; i++) { await page.click('#go'); ${wait}
          const now = performance.timeOrigin + performance.now(); list.push(now - await page.evaluate(() => at)); } return list`,
        { tab },
      );
      result[name] = summary(list);
    }
    return result;
  },
  async frames({ mcp, open, count }) {
    const tab = await open('/frames');
    await mcp.run("await page.waitForLoadState('load')", { tab });
    const read = () => mcp.call('snapshot', { tab, full: true });
    const result = {};
    for (const when of ['first', 'again']) {
      const [ms, { value, counts }] = await timed(() => count(read));
      const found = new Set(value.text.match(/"In \d+"/g)).size;
      if (found !== 16) throw new Error(`${found} of 16 buttons`);
      result[when] = { ms: Number(ms.toFixed(1)), executeScript: counts.executeScript };
    }
    return result;
  },
  /** A table with 63,000 elements, of which a snapshot shows the first rows or what was searched. */
  async largePage({ mcp, open }) {
    const tab = await open('/large');
    const lists = { snapshot: [], search: [] };
    for (let i = 0; i < 4; i += 1)
      for (const [name, search] of [['snapshot'], ['search', 'r2500c7']]) {
        const [ms, { text }] = await timed(() => mcp.call('snapshot', { tab, full: true, search }));
        if (!text.includes(search ?? 'r14c9')) throw new Error(text.slice(0, 300));
        lists[name].push(ms);
      }
    return { snapshot: summary(lists.snapshot), search: summary(lists.search) };
  },
  async queries({ mcp, open, count }) {
    const tab = await open('/query');
    const code = `let total = 0;
      for (let i = 0; i < 5; i++) {
        await page.fill('#q', 'k' + i);
        const r = await page.waitForResponse('/api/query', () => page.click('#go'));
        total += r.json().rows.length;
      }
      return total`;
    await mcp.run("return await page.inputValue('#q')", { tab });
    const [ms, { value, counts }] = await timed(() => count(() => mcp.run(code, { tab })));
    if (value !== 250) throw new Error(`${value} rows`);
    const { 'Network.enable': enable, 'Network.getResponseBody': bodies } = counts;
    return { ms: Number(ms.toFixed(1)), enable, bodies };
  },
  /** Explaining and trying out styles, on a page of ordinary size and on a very large one. */
  async styles({ mcp, open }) {
    const result = {};
    for (const [name, path, selector] of [
      ['small', '/form', 'button'],
      ['large', '/large', 'td >> nth=5'],
    ]) {
      const tab = await open(path);
      const codes = {
        inspect: `return (await page.inspect('${selector}', { props: ['color', 'padding'] })).styles.length`,
        preview: `const { id } = await page.css.preview('${selector.split(' ')[0]}', { paddingTop: 7 }); await page.css.reset(id); return id`,
        layout: 'return (await page.layout()).problems.length',
      };
      for (const [what, code] of Object.entries(codes)) {
        const list = [];
        for (let i = 0; i < 9; i += 1) list.push((await timed(() => mcp.run(code, { tab })))[0]);
        result[`${name} ${what}`] = summary(list.slice(1)).median;
      }
    }
    return result;
  },
  /** How long the hint takes when an element is missing and iframes do not answer. */
  async missing({ mcp, open }) {
    const tab = await open(`/dead-frames`);
    const code = "await page.click('#nothing', { timeout: 100 })";
    const [ms, { text }] = await timed(() => mcp.call('run', { tab, code }));
    if (!/no element matches/.test(text)) throw new Error(text);
    // Its iframes keep connections to the server that the next scenario needs.
    await mcp.call('tabs', { action: 'close', tab });
    return { ms: Number(ms.toFixed(1)) };
  },
  /** Several tabs in one script. The server takes 200 ms for each page. */
  async parallelTabs({ mcp, open }) {
    // The script starts on a tab that stays open.
    const tab = await open('/cold');
    const code = (n) => `const read = async (i) => {
        const tab = await tabs.open('${site.origin}/read?' + Math.random(), { newTab: true });
        const text = await tab.locator('h1').innerText(); await tab.close(); return text; };
      return (await Promise.all(Array.from({ length: ${n} }, (_, i) => read(i)))).length`;
    const one = [];
    const eight = [];
    for (let i = 0; i < 3; i += 1) {
      one.push((await timed(() => mcp.run(code(1), { tab })))[0]);
      eight.push((await timed(() => mcp.run(code(8), { tab })))[0]);
    }
    return { one: summary(one), eight: summary(eight) };
  },
};

/** The first click in a browser makes the debugging bar appear, so every round needs a new one. */
async function cold(build, port) {
  const result = {};
  for (const [name, read] of Object.entries({
    text: "document.getElementById('out').textContent",
    position: "document.getElementById('out').getBoundingClientRect().height && 'done'",
  })) {
    const rounds = times(4, async (i) => {
      const { chrome, mcp, open } = await start(build, port + i);
      try {
        const tab = await open('/cold');
        await mcp.call('tabs', { action: 'activate', tab });
        await mcp.run("return await page.textContent('#out')", { tab });
        const code = `await page.click('#go'); return await page.evaluate(() => ${read})`;
        const [ms, value] = await timed(() => mcp.run(code, { tab }));
        if (value !== 'done') throw new Error(value);
        return ms;
      } finally {
        await chrome.close();
      }
    });
    result[name] = summary(await Promise.all(rounds));
  }
  return result;
}

const builds = { ...(options.base ? { base: options.base } : {}), current: undefined };
const wanted = new RegExp(options.only ?? '.');
const results = {};
const note = (name, key, value) => {
  (results[name] ??= {})[key] = value;
  console.log(`${name.padEnd(16)} ${key.padEnd(8)} ${JSON.stringify(value)}`);
};
const running = {};
try {
  if (wanted.test('cold'))
    for (const [key, build] of Object.entries(builds))
      note('cold', key, await cold(build, key === 'base' ? 12500 : 12510));
  for (const [key, build] of Object.entries(builds)) {
    running[key] = await start(build, key === 'base' ? 12498 : 12499);
    running[key].count = await countCalls(running[key].chrome);
  }
  for (const [name, scenario] of Object.entries(scenarios))
    if (wanted.test(name))
      for (const [key, browser] of Object.entries(running))
        note(name, key, await scenario(browser));
} finally {
  await Promise.all(Object.values(running).map(({ chrome }) => chrome.close()));
  site.close();
}
if (options.json)
  fs.writeFileSync(options.json, `${JSON.stringify({ headed: HEADED, results }, null, 2)}\n`);
process.exit(0);
