import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useBrowser } from '../lib/setup.mjs';

const b = useBrowser(12438, {
  '/typing': `<title>Typing</title><input id=t><textarea id=area></textarea><div id=edit contenteditable style="white-space:pre-wrap"></div><input id=c type=checkbox>
    <select id=s><option value=1>One</option><option value=2>Two</option><option value=3>Three</option></select><iframe src="/inner"></iframe>
    <script>const log=[];addEventListener('keydown',e=>{log.push([e.key,e.code,(e.ctrlKey?'C':'')+(e.altKey?'A':'')+(e.shiftKey?'S':'')+(e.metaKey?'M':''),e.location].join('|'));if(e.ctrlKey||e.metaKey)e.preventDefault()})</script>`,
  '/inner': '<title>Inner</title><input id=in>',
});

/**
 * Run a script on the page after a reload. `value(id)` reads a field and `keys()` returns the keys pressed so
 * far as `key|code|modifiers|location`, without the modifier keys themselves.
 */
const go = async (code) =>
  b.mcp.run(
    `await page.reload(); const value = (id) => page.evaluate((id) => { const e = document.getElementById(id); return e.value ?? e.innerText }, id);
     const keys = () => page.evaluate(() => log.splice(0).filter((k) => !/^(Shift|Control|Alt|Meta)\\|/.test(k)));
     ${code}`,
    { tab: await b.open('/typing') },
  );
const pressed = (...chords) =>
  go(
    `await page.focus('#t'); for (const chord of ${JSON.stringify(chords)}) await page.keyboard.press(chord); return keys()`,
  );

test('typed text keeps its spaces', async () => {
  const code = `await page.locator('#t').pressSequentially(' a  b '); await page.focus('#area'); await page.keyboard.type('x y\\nz 中 文');
    await page.type('#edit', 'c d'); const frame = page.frameLocator('iframe').locator('#in'); await frame.pressSequentially('e f');
    await page.press('#c', ' '); return [await value('t'), await value('area'), await value('edit'), await frame.inputValue(), await page.locator('#c').isChecked()]`;
  assert.deepEqual(await go(code), [' a  b ', 'x y\nz 中 文', 'c d', 'e f', true]);
});

test('a tab in typed text stays in the field, and the Tab key moves the focus', async () => {
  const code = `await page.locator('#area').pressSequentially('a\\tb'); await page.locator('#t').pressSequentially('c\\td');
    const typed = [await value('t'), await value('area'), await value('edit')]; await page.press('#t', 'Tab');
    return [...typed, await page.evaluate(() => document.activeElement.id)]`;
  assert.deepEqual(await go(code), ['c\td', 'a\tb', '', 'area']);
});

test('Shift in a chord changes what is typed', async () => {
  const code = `for (const key of ['Shift+a', 'Shift+1', 'Shift+Slash', 'Shift+KeyB', 'Shift+Space', 'c', 'D', '!']) await page.press('#t', key);
    await page.press('#area', 'Shift+Enter'); return [await value('t'), await value('area')]`;
  assert.deepEqual(await go(code), ['A!?B cD!', '\n']);
  assert.deepEqual(await pressed('Control+Shift+k', 'Shift+Enter', 'Shift+Tab'), [
    'K|KeyK|CS|0',
    'Enter|Enter|S|0',
    'Tab|Tab|S|0',
  ]);
});

test('a capital letter in a shortcut does not add Shift', async () => {
  assert.deepEqual(await pressed('Control+S', 'Meta+S', 'Alt+T', 'Control++', 'Control+Shift+S'), [
    'S|KeyS|C|0',
    'S|KeyS|M|0',
    'T|KeyT|A|0',
    '+|Equal|C|0',
    'S|KeyS|CS|0',
  ]);
  const code = `await page.focus('#t'); await page.keyboard.down('Control'); await page.keyboard.press('S'); await page.keyboard.up('Control'); return keys()`;
  assert.deepEqual(await go(code), ['S|KeyS|C|0']);
});

test('keys can be named by their code', async () => {
  const code = `for (const key of ['Minus', 'BracketLeft', 'Backquote', 'Numpad5', 'NumpadAdd', 'NumpadDecimal']) await page.press('#t', key);
    await page.press('#area', 'NumpadEnter'); await page.keyboard.down('ShiftRight'); await page.keyboard.press('a'); await page.keyboard.up('ShiftRight');
    return [await value('t'), await value('area')]`;
  assert.deepEqual(await go(code), ['-[`5+.', '\nA']);
  assert.deepEqual(
    await pressed('Comma', 'Numpad1', 'NumpadEnter', 'CapsLock', 'Pause', 'PrintScreen'),
    [
      ',|Comma||0',
      '1|Numpad1||3',
      'Enter|NumpadEnter||3',
      'CapsLock|CapsLock||0',
      'Pause|Pause||0',
      'PrintScreen|PrintScreen||0',
    ],
  );
});

test('a missing text neither empties a field nor is typed', async () => {
  const code = `await page.fill('#t', 'kept'); const errors = [];
    for (const act of [() => page.fill('#t', undefined), () => page.fill('#t', null), () => page.locator('#t').pressSequentially(undefined), () => page.keyboard.type(undefined), () => page.keyboard.insertText(undefined)])
      errors.push(await act().then(() => 'no error', (error) => /^(\\S+) got undefined or null/.exec(error.message)?.[1]));
    const kept = await value('t'); await page.fill('#t', 42); const number = await value('t'); await page.locator('#t').clear(); return [errors, kept, number, await value('t')]`;
  assert.deepEqual(await go(code), [
    ['fill', 'fill', 'pressSequentially', 'keyboard.type', 'keyboard.insertText'],
    'kept',
    '42',
    '',
  ]);
});

test('selectOption never chooses an option that was not asked for', async () => {
  const code = `const select = page.locator('#s'); await select.selectOption('2'); const errors = [];
    for (const option of [3, { lable: 'Three' }, { value: 3 }, undefined]) errors.push(await select.selectOption(option).then(() => 'no error', (error) => error.message));
    const kept = await value('s'); return [errors.every((e) => e.startsWith('selectOption cannot use')), errors[0], kept, await select.selectOption('Three'), await select.selectOption({ index: 0 }), await select.selectOption([{ label: 'Two' }])]`;
  assert.deepEqual(await go(code), [
    true,
    'selectOption cannot use 3. Give "3" or {index: 3}, or an object with value (text), label (text) or index (number).',
    '2',
    ['3'],
    ['1'],
    ['2'],
  ]);
});
