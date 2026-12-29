/**
 * Whether `inspect` names the rule that really decides. Chrome does not tell, so it is worked out
 * from the order of the rules. Here every declaration on a page has a value of its own, so that the
 * computed value says which one has won. The pages are made up at random, the same ones every time.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';

/** Random numbers that are the same for the same seed. @returns {(limit: number) => number} */
function randomFrom(seed) {
  let state = seed * 7919 + 13;
  return (limit) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 0x7fffffff) * limit) % limit;
  };
}

/** Make up a page. @param {number} seed @returns {string} HTML. */
function pageOf(seed) {
  const random = randomFrom(seed);
  const pick = (list) => list[random(list.length)];
  let last = 1;
  const declaration = () => {
    const n = (last += 2);
    const text = pick([
      `order: ${n}`,
      `margin: ${n}px`,
      `margin-top: ${n}px`,
      `margin: ${n}px ${n + 1}px`,
      `letter-spacing: ${n}px`,
      `text-indent: ${n}px`,
      `text-indent: var(--n${n}, ${n}px)`,
      `margin: var(--n${n}, ${n}px)`,
    ]);
    return text + (random(4) ? '' : ' !important');
  };
  const block = () => Array.from({ length: 1 + random(3) }, declaration).join('; ');
  const simple = () =>
    pick([
      ...['.a', '.b', '.c', '.d', 'p', 'div', '*', '#i3', '#i7', '.a.b', '.c:not(.a)'],
      ...[':is(.a, #i5)', ':where(.b, #i4)', 'div .a', '.b > .c', 'div > *', '[class~=d]'],
    ]);
  const rule = (depth = 0) => {
    const inside =
      depth < 2 && !random(5) ? ` ${pick(['&.a', '.b &', '& > .c', '.d'])} { ${block()} }` : '';
    const text = `${simple()}${random(4) ? '' : `, ${simple()}`} { ${block()};${inside} }`;
    if (depth > 2 || random(2)) return text;
    const around = pick([
      ...['@layer one', '@layer two', '@layer one.inner', '@layer three', '@media all'],
      ...['@supports (top: 0)', '@scope (.a)', '@scope (div) to (.d)', '@media print'],
    ]);
    return `${around} { ${rule(depth + 1)} ${random(2) ? rule(depth + 1) : ''} }`;
  };
  const rules = (count) => Array.from({ length: count }, () => rule()).join('\n');
  let id = 0;
  const element = (depth) => {
    const tag = depth < 3 ? pick(['div', 'div', 'p']) : 'p';
    const classes = ['a', 'b', 'c', 'd'].filter(() => !random(3)).join(' ');
    const style = random(5) ? '' : ` style="${block()}"`;
    const children =
      tag === 'div' ? Array.from({ length: 2 }, () => element(depth + 1)).join('') : 'x';
    return `<${tag} id=i${(id += 1)} class="${classes}"${style}>${children}</${tag}>`;
  };
  const tree = Array.from({ length: 8 }, () => element(0)).join('');
  return `<!doctype html><title>Seed ${seed}</title><style>${rules(40)}</style><style>@layer three, two;\n${rules(40)}</style>${tree}`;
}

/** More of them for a longer search: SEEDS=5-20 */
const [from, to] = (process.env.SEEDS ?? '1-4').split('-').map(Number);
const SEEDS = Array.from({ length: to - from + 1 }, (_, i) => from + i);
const b = useBrowser(
  12453,
  Object.fromEntries(SEEDS.map((seed) => [`/seed${seed}`, pageOf(seed)])),
);
/** Explains all elements of a page, and reads what the browser has made of them. */
const code = `const props = ['order', 'margin-top', 'margin-left', 'letter-spacing', 'text-indent'];
  const ids = await page.evaluate(() => [...document.querySelectorAll('[id]')].slice(0, 30).map((e) => e.id));
  const wrong = []; let count = 0;
  for (const id of ids) {
    const values = await page.locator('#' + id).evaluate((e, names) => { const c = getComputedStyle(e); return names.map((n) => parseFloat(c.getPropertyValue(n)) || 0); }, props);
    for (const [i, prop] of props.entries()) {
      const [line] = (await page.inspect('#' + id, { props: prop })).styles;
      const declared = /← .*?\\{ [\\w-]+: ([^}]*?)(?: !important)? \\}/.exec(line)?.[1];
      const numbers = (declared ?? '0').replace(/--n\\d+/g, '').match(/\\d+/g).map(Number);
      count += 1;
      if (values[i] === 0 ? declared !== undefined : !numbers.includes(values[i])) wrong.push([id, prop, values[i], line.slice(0, 300)]);
    }
  }
  return { count, wrong }`;

for (const seed of SEEDS)
  test(
    `the rule that is named is the one that decides, page ${seed}`,
    { concurrency: true },
    async () => {
      const mcp = await new McpClient(b.port).connect();
      const tab = await b.open(`/seed${seed}`);
      const { count, wrong } = await mcp.run(code, { tab, timeoutMs: 50_000 });
      assert.ok(count >= 50, `${count} looked at`);
      assert.deepEqual(wrong, []);
    },
  );
