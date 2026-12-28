/**
 * Benchmark against Playwriter: the same tasks, in the same isolated Chrome, each tool through its
 * own public interface (MCP over HTTP here, the CLI there).
 *
 * Playwriter is optional. It is used when its CLI is on PATH and PLAYWRITER_EXTENSION points to an
 * unpacked copy of its extension.
 *
 * Usage: node e2e/bench.mjs [rounds]
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { launch } from './lib/chrome.mjs';
import { McpClient } from './lib/mcp.mjs';
import { startSite } from './lib/site.mjs';

const PORT = 12399;
const rounds = Number(process.argv[2] ?? 7);
const run = promisify(execFile);

/** Scripts are plain Playwright code, so both tools run the same text. */
const tasks = (origin) => ({
  'Fill 10 fields and submit': {
    code: `await page.goto('${origin}/form');
for (let i = 0; i < 8; i++) await page.fill('#i' + i, 'value ' + i);
await page.selectOption('#s', 'b');
await page.check('#c');
await page.click('#go');
return await page.textContent('#ok');`,
    expect: 'value 0|value 1|value 2|value 3|value 4|value 5|value 6|value 7|b|true',
  },
  'Read 200 rows over 10 pages': {
    code: `await page.goto('${origin}/list');
const rows = [];
for (let p = 1; p <= 10; p++) {
  await page.waitForFunction((n) => document.getElementById('pg').textContent === 'page ' + n, p);
  rows.push(...(await page.locator('#t tr').allInnerTexts()));
  if (p < 10) await page.click('#next');
}
return rows.length + ' ' + rows.at(-1);`,
    expect: '200 row 199\t171',
  },
  'Run 5 queries against a 300 ms API': {
    code: `await page.goto('${origin}/query');
let total = 0;
for (let i = 0; i < 5; i++) {
  await page.fill('#q', 'k' + i);
  const [response] = await Promise.all([page.waitForResponse(/api.query/), page.click('#go')]);
  total += (await response.json()).rows.filter((row) => row.startsWith('k' + i)).length;
}
return total;`,
    expect: '250',
  },
  'Snapshot of a page with 1800 elements': {
    code: `await page.goto('${origin}/big');
return (await SNAPSHOT).length;`,
    ours: 'page.snapshot({ maxChars: 1e6 })',
    theirs: 'snapshot({ page })',
  },
});

/** Median of a list of numbers. */
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/**
 * Time repeated runs of a function.
 * @param {() => Promise<string>} task Runs the task once and returns its result.
 * @param {string} [expected] Result every run must produce.
 * @returns {Promise<{ms: number, min: number, max: number, last: string}>} Wall time per run.
 */
async function time(task, expected) {
  const times = [];
  let last;
  for (let i = 0; i < rounds; i += 1) {
    const start = performance.now();
    last = await task();
    times.push(performance.now() - start);
    if (expected !== undefined && last !== expected) throw new Error(`Wrong result: ${last}`);
  }
  return { ms: median(times), min: Math.min(...times), max: Math.max(...times), last };
}

/**
 * Open a Playwriter session in the isolated browser.
 * @param {string} profileKeyBefore Browser keys that existed before ours was started.
 * @returns {Promise<{exec: (code: string) => Promise<string>, close: () => Promise<unknown>}>}
 */
async function playwriter(profileKeyBefore) {
  let key;
  for (let i = 0; i < 40 && !key; i += 1) {
    key = (await browserKeys()).find((k) => !profileKeyBefore.includes(k));
    if (!key) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!key) throw new Error('The Playwriter extension did not connect');
  const { stdout } = await run('playwriter', [
    'session',
    'new',
    '--browser',
    key,
    '--tab-group',
    'bench',
  ]);
  const session = /Session (\d+)/.exec(stdout)[1];
  const exec = async (code) => {
    const wrapped = `const page = state.page ??= await context.newPage(); console.log('RESULT:' + await (async () => { ${code} })())`;
    const result = await run('playwriter', ['-s', session, '--timeout', '20000', '-e', wrapped], {
      maxBuffer: 1e8,
    });
    return /RESULT:([^\n]*)/.exec(result.stdout)?.[1];
  };
  await exec('return 1');
  return { exec, close: () => run('playwriter', ['session', 'delete', session]) };
}

/** Browser keys Playwriter knows. */
async function browserKeys() {
  const { stdout } = await run('playwriter', ['browser', 'list']);
  return [...stdout.matchAll(/^(install:\S+)/gm)].map((match) => match[1]);
}

const extension = process.env.PLAYWRITER_EXTENSION;
const compare = !!extension && fs.existsSync(path.join(extension, 'manifest.json'));
const keysBefore = compare ? await browserKeys() : [];
const site = await startSite();
const chrome = await launch({ port: PORT, extensions: compare ? [extension] : [] });
let other;
try {
  const client = await new McpClient(PORT).connect();
  await client.call('tabs', { action: 'open', url: `${site.origin}/form` });
  other = compare ? await playwriter(keysBefore) : undefined;
  for (const [name, task] of Object.entries(tasks(site.origin))) {
    const ours = await time(async () => {
      const { text, isError } = await client.call('run', {
        code: task.code.replace('SNAPSHOT', task.ours),
      });
      if (isError) throw new Error(text);
      return /^=> ([^\n]*)/m.exec(text)[1];
    }, task.expect);
    const theirs =
      other &&
      (await time(() => other.exec(task.code.replace('SNAPSHOT', task.theirs)), task.expect));
    const show = (r) => `${r.ms.toFixed(0)} ms (${r.min.toFixed(0)}–${r.max.toFixed(0)})`;
    console.log(
      `${name}\n  mcp-chrome-pro ${show(ours)}${task.expect ? '' : ` result ${ours.last}`}`,
    );
    if (theirs)
      console.log(
        `  playwriter     ${show(theirs)}${task.expect ? '' : ` result ${theirs.last}`}   ${(theirs.ms / ours.ms).toFixed(1)}x`,
      );
  }
} finally {
  await other?.close().catch(() => undefined);
  await chrome.close();
  site.close();
}
process.exit(0);
