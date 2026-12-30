/**
 * Looks for what goes wrong only now and then: two clients do things at random in a page that is
 * reloaded, closed and changed under them, and calls are given up in the middle. Afterwards nothing
 * of all that may be left in the pages, and every tab must be free.
 *
 * Usage: node e2e/soak.mjs [--seeds 1-3] [--seconds 40] [--verbose]
 *   Every seed gets a browser of its own, and all run at the same time. The same seed makes the same
 *   choices, but what they meet depends on the time everything takes. HEADED=1 shows the browsers.
 */
import { parseArgs } from 'node:util';
import { launch } from './lib/chrome.mjs';
import { McpClient } from './lib/mcp.mjs';
import { startSite } from './lib/site.mjs';
import { workerOf } from './lib/worker.mjs';

const { values: options } = parseArgs({
  options: {
    seeds: { type: 'string', default: '1-3' },
    seconds: { type: 'string', default: '40' },
    verbose: { type: 'boolean' },
  },
});
const [first, last] = options.seeds.split('-').map(Number);
const seeds = Array.from({ length: (last ?? first) - first + 1 }, (_, i) => first + i);
const DURATION_MS = Number(options.seconds) * 1000;
/** No call may take longer: the longest one has 8 seconds, and may wait 20 for its turn. */
const LONGEST_MS = 32_000;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Random numbers that are the same for the same seed. @returns {(limit: number) => number} */
function randomFrom(seed) {
  let state = seed * 7919 + 13;
  return (limit) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 0x7fffffff) * limit) % limit;
  };
}

const css = `.card{padding:4px;margin:10px;border:1px solid;transition:all .2s}.card:hover{color:red}.row{display:flex;gap:4px}.btn{padding:2px 8px}`;
const page = (title, more = '') => `<!doctype html><title>${title}</title><style>${css}</style>
  <div class=row><button class=btn id=add>Add</button><button class=btn id=ask onclick="confirm('Sure?')">Ask</button><input id=text></div>
  <div id=list><div class=card>First</div></div><div id=host></div>${more}
  <script>add.onclick=()=>{const e=document.createElement('div');e.className='card';e.textContent='Card '+list.children.length;list.append(e);if(list.children.length>12)list.replaceChildren(e)};
  host.attachShadow({mode:'open'}).innerHTML='<style>.card{color:blue}</style><p class=card>In the shadow</p>';
  setInterval(()=>{const c=list.lastElementChild;c.hidden=!c.hidden},700)</script>`;

/** What clients do. Each entry is a script, or a tool with its arguments. */
const steps = [
  "await page.click('#add')",
  "await page.click('#ask')",
  "await page.fill('#text', 'value')",
  "await page.keyboard.type('abc')",
  "return await page.inspect('.card >> nth=0')",
  "return await page.inspect('.btn >> nth=0', { state: 'hover', props: ['color', 'padding'] })",
  "return await page.css.preview('.card', { padding: 8, color: 'teal' })",
  "return await page.css.preview('.card:hover', { opacity: 0.5 })",
  "return await page.css.preview('.card', { padding: 12 }, { frame: '#f' })",
  'return await page.css.undo().catch(() => null)',
  'return await page.css.reset()',
  'return await page.css.export()',
  'return await page.css.verify().catch(() => null)',
  "return await page.css.variants('.row', { a: { gap: 9 }, b: { gap: 20 } })",
  "return await page.css.compare('#add', '#ask')",
  'return await page.layout()',
  'return await page.layout({ widths: [390, 900] })',
  "return await page.measure('.row > *')",
  "await page.visual.mark('m')",
  "return await page.visual.diff('m').catch(() => null)",
  'await page.setViewportSize({ width: 500, height: 600, mobile: true }); await page.screenshot()',
  "await page.emulateMedia({ colorScheme: 'dark' }); await page.waitForTimeout(50)",
  "return await page.frameLocator('#f').locator('.card').first().evaluate((e) => e.textContent)",
  'return (await page.frames()).length',
  "await Promise.all([page.inspect('.btn >> nth=0'), page.inspect('.card >> nth=0'), page.click('#add')])",
  "await page.reload(); await page.css.preview('.btn', { padding: 9 })",
  "for (let i = 0; i < 65; i++) { await page.click('#add').catch(() => 0); await page.waitForTimeout(80); }",
  "await page.goto(page.url().includes('one') ? '/two' : '/one')",
  ['snapshot', {}],
  ['screenshot', {}],
  ['screenshot', { selector: '.row' }],
  ['screenshot', { labels: true }],
  ['tabs', { action: 'list' }],
];
/** Errors that are right when a page is changed, closed or taken away in the middle of a step. */
const EXPECTED = [
  /is closed|no element matches|no matching element|this ref is gone|has not loaded or does not answer/,
  /Execution context|context was destroyed|navigated|navigation|The page was|not ready|is loading/i,
  /The element is gone|iframe (?:was|has)|No picture|There is no picture|time limit|timed out/,
  /call was cancelled|client disconnected|pressed "Cancel"|connection to the tab ended|ended the debugging/,
  /did not become free|earlier script of this connection|Another client/,
  /element is (?:not visible|moving|not)|covers the element|No element matches/,
  /Session not found|Inspected target navigated or closed|Cannot find context|does not answer/,
];

/** Run one seed. @returns {Promise<string[]>} What went wrong. */
async function soak(seed, port) {
  const random = randomFrom(seed);
  const wrong = [];
  const site = await startSite({
    '/one': page('One', '<iframe id=f src="/inner" width=300 height=80></iframe>'),
    '/two': page('Two', `<iframe id=f srcdoc="<b class=card>Doc</b>"></iframe>`),
    '/inner': `<style>${css}</style><b class=card>Inner</b><b class=card>Other</b>`,
  });
  // Short calls, so that some scripts outlast theirs.
  const chrome = await launch({ port, config: { callSeconds: 5 } });
  const inWorker = await workerOf(chrome);
  const counts = { calls: 0, errors: 0, faults: 0, long: 0 };
  /** How often each error came. */
  const kinds = new Map();
  const isOver = Date.now() + DURATION_MS;
  /** Tab each client works in. */
  const tabs = [];
  try {
    const openTab = async (mcp) => {
      const url = `${site.origin}/${random(2) ? 'one' : 'two'}`;
      const { text } = await mcp.call('tabs', { action: 'open', url, newTab: true });
      return Number(/\[tab (\d+)\]/.exec(text)?.[1]);
    };
    const client = async (number) => {
      let mcp = await new McpClient(port).connect();
      tabs[number] = await openTab(mcp);
      while (Date.now() < isOver) {
        const step = steps[random(steps.length)];
        const [name, args] =
          typeof step === 'string'
            ? [
                'run',
                {
                  code: step.replace("'/", `'${site.origin}/`).replace("'/", `'${site.origin}/`),
                  timeoutMs: 8000,
                },
              ]
            : step;
        const started = Date.now();
        const id = `call-${number}-${counts.calls}`;
        const params = { name, arguments: name === 'tabs' ? args : { ...args, tab: tabs[number] } };
        const calling = mcp.post({ id, method: 'tools/call', params });
        const isGivenUp = !random(9);
        if (isGivenUp) {
          await wait(random(300));
          const cancelled = { method: 'notifications/cancelled', params: { requestId: id } };
          await mcp.post(cancelled).catch(() => undefined);
        }
        const reply = await calling.catch((error) => ({ failed: String(error) }));
        const ms = Date.now() - started;
        counts.calls += 1;
        const text =
          reply?.failed ?? reply?.result?.content?.map((c) => c.text ?? '').join('\n') ?? '';
        if (ms > LONGEST_MS)
          wrong.push(`${ms} ms for ${JSON.stringify(step)}: ${text.slice(0, 300)}`);
        if (reply?.result?.isError || reply?.failed) {
          counts.errors += 1;
          const kind = (text.split('Error: ')[1] ?? text).replace(/\d+/g, 'N').slice(0, 260);
          kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
          // The bridge says this when the extension has not answered at all, which is never right.
          const isHung = /\btool timed out after/.test(text);
          if (isHung || !EXPECTED.some((known) => known.test(text)))
            wrong.push(`${JSON.stringify(step)}: ${text.slice(0, 400)}`);
        }
        const running = /"resume": "(\w+)"/.exec(text)?.[1];
        if (running) counts.long += 1;
        // Some are waited for, some ended, and the others are in the way of the next step.
        if (running && random(3)) {
          const next = random(2) ? { resume: running } : { stop: running };
          const started = Date.now();
          const answer = await mcp.call('run', next).catch((error) => ({ text: String(error) }));
          const isRight = !answer.isError || EXPECTED.some((known) => known.test(answer.text));
          // It has to end like every other call, and the script that it is about must exist.
          if (!isRight || Date.now() - started > 8000 || /There is no script/.test(answer.text))
            wrong.push(`${JSON.stringify(next)}: ${answer.text.slice(0, 400)}`);
          if (next.stop && /Still running/.test(answer.text))
            wrong.push(`${running} was not stopped: ${answer.text.slice(0, 400)}`);
        }
        if (/is closed/.test(text)) tabs[number] = await openTab(mcp);
        // Sometimes a client goes away without a word, or says goodbye, and another one comes.
        if (!random(40)) {
          await mcp.close();
          mcp = await new McpClient(port).connect();
        }
      }
      await mcp.close();
    };
    /** Does to the tabs what their user and their pages do. */
    const trouble = async () => {
      while (Date.now() < isOver) {
        await wait(300 + random(1200));
        const tab = tabs[random(2)];
        if (!tab) continue;
        counts.faults += 1;
        const inPage = (code) =>
          `chrome.scripting.executeScript({ target: { tabId: ${tab} }, world: 'MAIN', func: () => { ${code} } })`;
        const fault = [
          `chrome.tabs.reload(${tab})`,
          `chrome.tabs.update(${tab}, { url: '${site.origin}/${random(2) ? 'one' : 'two'}' })`,
          inPage("document.getElementById('f')?.remove()"),
          inPage(
            "document.querySelectorAll('.card').forEach((e) => e.replaceWith(e.cloneNode(true)))",
          ),
          inPage(
            "const e = document.getElementById('f'); if (e) e.src = '/inner?' + Math.random()",
          ),
          `chrome.tabs.update(${tab}, { active: true })`,
          random(3) ? inPage('scrollTo(0, 50)') : `chrome.tabs.remove(${tab})`,
          `chrome.debugger.detach({ tabId: ${tab} }).then(() => chrome.debugger.onDetach.dispatch({ tabId: ${tab} }, 'canceled_by_user'))`,
        ][random(8)];
        // A page with an open dialog does not answer this, either.
        await Promise.race([inWorker(`${fault}.then(() => 1)`).catch(() => undefined), wait(3000)]);
      }
    };
    await Promise.all([client(0), client(1), trouble()]);

    // Everybody is gone. A new client gets every tab at once, and finds it as its page has made it.
    await wait(500);
    const mcp = await new McpClient(port).connect();
    const open = await inWorker(
      "chrome.tabs.query({ url: 'http://*/*' }).then((all) => all.map(({ id }) => id))",
    );
    for (const tab of open) {
      // A dialog that was open when the user pressed "Cancel" is left to them. Here nobody answers it.
      const { text: first } = await mcp.call('run', { tab, code: 'return 1' });
      if (/does not answer, so nothing was done/.test(first)) {
        await inWorker(`chrome.tabs.reload(${tab}).then(() => 1)`);
        await wait(1000);
      }
      const started = Date.now();
      const look = `const read = () => { const roots = [document]; for (const root of roots) for (const e of root.querySelectorAll('*')) if (e.shadowRoot) roots.push(e.shadowRoot);
          return { sheets: roots.reduce((sum, root) => sum + root.adoptedStyleSheets.length, 0), marks: /data-mcp|mcp-chrome-pro/.test(document.documentElement.outerHTML), dark: matchMedia('(prefers-color-scheme: dark)').matches, touch: navigator.maxTouchPoints, wide: innerWidth }; };
        const all = [await page.evaluate(read)]; if (await page.locator('#f').count()) all.push(await page.frameLocator('#f').locator('html').evaluate(read)); return all`;
      const { text, isError } = await mcp.call('run', { tab, code: look });
      const ms = Date.now() - started;
      if (isError) wrong.push(`a tab is not free afterwards: ${text.slice(0, 300)}`);
      else
        for (const [i, found] of JSON.parse(/^=> (.*)$/m.exec(text)[1]).entries()) {
          const where = `tab ${tab}${i ? ', iframe' : ''}`;
          if (found.sheets) wrong.push(`${where}: ${found.sheets} stylesheets are left`);
          if (found.marks) wrong.push(`${where}: marks are left`);
          if (found.touch) wrong.push(`${where}: it still pretends to be a phone`);
          if (!i && found.wide < 900) wrong.push(`${where}: it is still ${found.wide}px wide`);
        }
      if (ms > 4000) wrong.push(`a tab was free only after ${ms} ms`);
    }
    await mcp.close();
    await wait(10_800);
    const attached = await inWorker(
      "chrome.debugger.getTargets().then((all) => all.filter((t) => t.attached && t.type === 'page' && t.url.startsWith('http')).length)",
    );
    if (attached) wrong.push(`the debugger is still connected to ${attached} tabs`);
    const { targetInfos } = await chrome.cdp('Target.getTargets');
    const workers = targetInfos.filter(({ type }) => type === 'worker').length;
    // One is always kept ready for the next client.
    if (workers > 1) wrong.push(`${workers - 1} sandboxes are left`);
  } finally {
    await chrome.close();
    site.close();
  }
  console.log(`seed ${seed}: ${JSON.stringify(counts)}, ${wrong.length} problems`);
  if (options.verbose)
    [...kinds]
      .sort((a, b) => b[1] - a[1])
      .forEach(([kind, count]) => console.log(`  ${count} × ${kind}`));
  return wrong.map((text) => `seed ${seed}: ${text}`);
}

const started = Date.now();
const results = await Promise.all(seeds.map((seed) => soak(seed, 12470 + (seed % 25))));
const wrong = results.flat();
[...new Set(wrong)].slice(0, 40).forEach((text) => console.log(`- ${text}`));
console.log(`${wrong.length} problems in ${Math.round((Date.now() - started) / 1000)}s`);
process.exit(wrong.length ? 1 : 0);
