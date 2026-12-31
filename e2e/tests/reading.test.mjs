import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';
import { workerOf } from '../lib/worker.mjs';

const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
/** Lists whose items have names from labels, stylesheets and the browser. */
function namedPage() {
  const list = (item) => Array.from({ length: 60 }, (_, i) => item(i)).join('');
  const special = {
    0: '<button class=icon>Confirm</button>',
    1: '<button>Print order</button>',
    2: '<button>Approved</button>',
    50: '<button class=late>x</button>',
    3: '<button>打印订单 3</button>',
    51: '<button><i aria-label="打印"></i>订单 51</button>',
    52: '<button><i title="打印"></i>订单 52</button>',
    53: '<button aria-label="more"><i aria-label="打印">x</i>订单 53</button>',
    54: '<button>打印<i aria-hidden=true>x</i>订单 54</button>',
    55: '<button>打印\ue001订单 55</button>',
    56: '<button><i aria-label=Print>*</i> <span>order</span></button>',
    57: '<button id=styled>firm</button>',
  };
  const values = { 0: 'value="Submit all" type=button', 57: 'type=submit' };
  return `<title>Named</title><style id=sheet>#styled::before{content:"Con"} .icon::before{content:"\\e900"}
    .late::after{content:""} .unused::after{content:"Unused"} td::before{content:attr(data-label)}</style>
    <main>${list((i) => special[i] ?? `<button class=icon>b${i}</button>`)}</main>
    <form>${list((i) => `<input ${values[i] ?? `type=button value=b${i}`}>`)}</form>
    <table>${list((i) => `<tr><td data-label=Price>${i}<td data-label=${i === 58 ? 'Rebate' : 'Tax'}>${i}</tr>`)}</table>`;
}
const b = useBrowser(12434, {
  // The second page of a list whose rows are all in the document, with a selected row further down.
  '/rows': `<title>Rows</title><table>${Array.from({ length: 900 }, (_, i) => `<tr ${i < 300 ? 'hidden' : ''} ${i === 700 ? 'aria-selected=true' : ''}><td>Row ${i}</td><td><button>Edit ${i}</button></td></tr>`).join('')}</table>
    <div>${Array.from({ length: 60 }, (_, i) => `<div>Item ${i} <button ${i === 55 ? 'aria-labelledby=far' : ''}>b</button></div>`).join('')}</div><b id=far>From elsewhere</b>`,
  // A page too long for a snapshot. Its dialog is at the end of the document, as with most component
  // libraries, behind the containers of many other things that could open.
  '/covered': `<title>Behind</title><main>${Array.from({ length: 30 }, (_, s) => `<section aria-label="Part ${s}"><h2>Part ${s}</h2>${Array.from({ length: 30 }, (_, i) => `<p>Paragraph ${s}-${i} with some words of text</p>`).join('')}</section>`).join('')}</main>
    ${'<div><span>Layer</span></div>'.repeat(50)}
    <div id=layer style="display:none"><div style="position:fixed;inset:0;background:#0008"></div>
      <div role=dialog aria-modal=true aria-label="Confirm order" style="position:fixed;top:50px;left:50px;background:#fff"><p>Pay 42?</p><button onclick="document.title='paid'">Pay now</button></div></div>`,
  // Two things of the same name that only their surroundings tell apart, with much between them.
  '/accounts': `<title>Accounts</title>${['A', 'B'].map((name) => `<section aria-label="Account ${name}"><div role=dialog aria-label=Settings><button onclick="document.title='${name}'">Save</button></div></section>`).join('<button>Save draft</button>'.repeat(20))}`,
  // Several dialogs that are open at the same time, together too long for a snapshot, the last one in front.
  '/stacked': `<title>Stacked</title><main>Home</main>${Array.from({ length: 5 }, (_, d) => `<div role=dialog aria-label="Item ${d}" style="position:fixed;inset:10px;overflow:auto;background:#fff">${Array.from({ length: 12 }, (_, s) => `<section aria-label="Part ${s}">${Array.from({ length: 10 }, (_, i) => `<p>Note ${d}-${s}-${i} with some more words</p>`).join('')}</section>`).join('')}<button onclick="document.title='saved ${d}'">Save</button></div>`).join('')}`,
  // A question in front of everything, and further down a dialog that is only kept for later.
  '/asked': `<title>Asked</title><div role=alertdialog aria-label="Delete?" style="position:fixed;inset:20px;background:#eee"><button>Cancel</button></div><main>Home</main>
    <div role=dialog aria-hidden=true>${Array.from({ length: 12 }, (_, s) => `<section aria-label="Part ${s}"><h3>Part ${s}</h3>${Array.from({ length: 30 }, (_, i) => `<p>Term ${s}-${i} with some more words of the contract</p>`).join('')}</section>`).join('')}</div>`,
  '/tall':
    '<title>Tall</title><body style="margin:0"><div style="height:7000px;background:linear-gradient(red,blue)">x</div>',
  '/taller': '<title>Taller</title><body style="margin:0"><div style="height:15000px">x</div>',
  '/items': `<title>Items</title><main>${Array.from({ length: 60 }, (_, i) => `<section aria-label="S${i}"><h3>Item ${i}</h3><button>Buy ${i}</button></section>`).join('')}</main>
    <script>const change=()=>{document.querySelector('h3').textContent='Changed'}</script>`,
  '/controls': (url, _q, response) =>
    response.end(`<title>Controls</title><button style="margin:40px" onclick="this.textContent='hit'" aria-label="Icon only">★</button><a href=/form><b>Link</b> text</a><p>Plain text</p>
      <button style="position:absolute;top:3000px">Far</button><br><iframe style="border:5px solid" src="http://localhost:${url.searchParams.get('port')}/inner"></iframe>`),
  // Pages built from parts put whole documents into shadow DOM.
  '/parts': `<title>Parts</title><h1>Shell</h1><div id=part></div><script>
    const root = document.createElement('html'); root.innerHTML = '<head></head><body><h2>Part</h2><button>In the part</button></body>';
    part.attachShadow({ mode: 'open' }).append(root)</script>`,
  '/shows-parts': '<title>Shows parts</title><iframe src="/parts"></iframe>',
  '/waits-for-frame': '<title>Waits</title><button>Outside</button><iframe src="/never"></iframe>',
  '/never': () => undefined,
  '/inner': '<button onclick="this.textContent=\'inner hit\'">Inside</button>',
  // Forms of 50 fields, each with a row of its own around it or not, and the button at the end.
  '/fields': (url, _q, response) => {
    const tag = url.searchParams.get('row');
    const row = (content) => (tag ? `<${tag}>${content}</${tag}>` : content);
    const fields = Array.from({ length: 50 }, (_, i) =>
      row(tag ? `<label>field ${i} <input></label>` : `<input aria-label="field ${i}">`),
    );
    const end = [
      '<input type=checkbox aria-label="I agree">',
      '<input type=submit value="Send it">',
    ];
    response.end(`<title>Fields</title><form>${fields.join('')}${end.map(row).join('')}</form>`);
  },
  '/similar': `<title>Similar</title><form>${Array.from({ length: 60 }, (_, i) => {
    const field = {
      30: '<input type=number aria-label=Amount>',
      40: '<input type=search aria-label=Customer>',
    };
    return i < 59
      ? `<div>${field[i] ?? `<input aria-label="field ${i}">`}<button type=button>Help ${i}</button></div>`
      : '<div><button>Send it</button></div>';
  }).join('')}</form>
    <ul>${Array.from({ length: 60 }, (_, i) => `<li><label><input type=checkbox ${i === 44 ? 'checked' : ''}>choice ${i}</label></li>`).join('')}</ul>
    <ol>${Array.from({ length: 60 }, (_, i) => `<li><input type=radio name=r${i} aria-label=a checked><input type=radio name=r${i} aria-label=b></li>`).join('')}</ol>`,
  // Buttons 200 px from the top of the window at any position of the page, one of them in an iframe.
  '/scrolled': `<title>Scrolled</title><style>body{margin:0;height:5000px}button{width:100px;height:50px;border:0;background:#fff}
    #page{position:fixed;left:300px;top:200px}iframe{position:fixed;left:600px;top:150px;width:200px;height:200px;border:0}</style>
    <button id=page>Page</button><iframe srcdoc="<style>body{margin:0;height:900px}button{position:absolute;left:50px;top:50px;width:100px;height:50px;border:0;background:#fff}</style><button>Frame</button>"></iframe>`,
  '/high': `<title>High</title><style>body{margin:0;height:4000px}button{position:absolute;left:50px;width:100px;height:50px;border:0;background:#fff}</style>
    <button style="top:100px">One</button><button style="top:1975px">Two</button><button style="top:3700px">Three</button>`,
  // Buttons that change what they are called: by themselves, when they are pressed, and by counting.
  '/changing': `<title>Changing</title><button id=view onclick="document.title='hit '+this.textContent">View</button>
    <button id=play onclick="this.textContent=this.textContent==='Play'?'Pause':'Play'">Play</button>
    <button id=many onclick="document.title='many'">Delete (0)</button><button id=wait onclick="document.title='sent'">重新发送 59s</button><input id=field aria-label=Name><iframe src="/changing-inner"></iframe>`,
  // A table with a hint or a label in every row, or nothing of the kind.
  '/hints': (url, _q, response) => {
    const extra = url.searchParams.get('extra') ?? '';
    const row = (i) =>
      `<tr><td><div ${extra}>Order ${i}</div>${'<td><div>x</div>'.repeat(9)}<td><button>Edit ${i}</button></tr>`;
    response.end(
      `<title>Hints</title><table>${Array.from({ length: 300 }, (_, i) => row(i)).join('')}</table>`,
    );
  },
  // A list that uses its buttons again when another day is chosen, and a countdown.
  '/slots': `<title>Slots</title><div id=list></div><button id=again onclick="document.title='sent'">重新发送 1:00</button><script>
    const show = (times) => times.forEach((time, i) => { const slot = list.children[i] ?? list.appendChild(document.createElement('button')); slot.textContent = 'Book ' + time; slot.onclick = () => { document.title = 'booked ' + time; }; });
    show(['10:30', '11:00']);
    const start = () => { const from = Date.now(); setInterval(() => { again.textContent = '重新发送 0:' + String(60 - Math.floor((Date.now() - from) / 1000)).padStart(2, '0'); }, 100); }</script>`,
  '/changing-inner':
    '<button onclick="top.document.title=\'hit \'+this.textContent">Inner view</button>',
  // The first of many buttons has its name from its text, the others that match have it from elsewhere.
  '/named': namedPage(),
  // More controls than anybody reads, and the page that comes after it.
  '/crowded': `<title>Crowded</title><button>View</button>${'<button>Item</button>'.repeat(10_000)}`,
  '/next': `<title>Next</title><button onclick="document.title='deleted'">Delete</button>`,
  // A page that uses its elements again for other things, as frameworks do.
  '/reused': `<title>Reused</title><button id=one onclick="document.title='hit '+this.textContent">View</button><div id=list>${Array.from({ length: 60 }, (_, i) => `<button onclick="document.title='hit '+this.textContent">Delete order ${i}</button>`).join('')}</div>`,
  '/article': `<title>Article</title><nav><a href=/x>Menu entry</a></nav><div class=layout><aside>Advert</aside><div class=content>
    <h1>Big <em>news</em></h1><p>${words(60)} with a <a href="/form">link</a> and <code>code</code>.</p><h2>List</h2><ol><li>One<ul><li>Nested</ul><li>Two</ol>
    <table><tr><th>A<th>B<tr><td>1<td>2|3</table><pre><code class="language-js">let a = 1;\n  b();</code></pre><blockquote>Quote</blockquote><p style="display:none">Secret</p><button>Share</button></div></div><footer>Imprint</footer>`,
});

/** Width and height of a JPEG. */
function jpegSize({ data }) {
  const bytes = Buffer.from(data, 'base64');
  for (let i = 2; ; i += 2 + bytes.readUInt16BE(i + 2))
    if (bytes[i + 1] >= 0xc0 && bytes[i + 1] <= 0xc2)
      return [bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5)];
}

test('long pages become several readable images, files stay whole', async () => {
  const tall = await b.mcp.call('screenshot', { tab: await b.open('/tall'), fullPage: true });
  assert.equal(tall.images.length, 3);
  for (const image of tall.images) assert.ok(Math.max(...jpegSize(image)) <= 2500);
  assert.match(tall.text, /3 images show the 7000px from top to bottom, 2333px each/);
  const tab = await b.open('/taller');
  const taller = await b.mcp.call('screenshot', { tab, fullPage: true });
  assert.equal(taller.images.length, 4);
  assert.match(taller.text, /last 5000px are missing/);
  const file = path.join(b.chrome.profile, 'whole.jpg');
  await b.mcp.call('screenshot', { tab, fullPage: true, path: file });
  assert.equal(jpegSize({ data: fs.readFileSync(file).toString('base64') })[1], 15_000);
  const small = await b.mcp.call('screenshot', { tab });
  assert.equal(small.images.length, 1);
  assert.doesNotMatch(small.text, /Note/);
});

test('wide pages are scaled, and the note tells how to convert positions', async () => {
  const tab = await b.open('/tall');
  const code =
    'await page.setViewportSize({width: 3200, height: 1000}); return await page.screenshot()';
  const { text, images } = await b.mcp.call('run', { tab, code });
  assert.equal(jpegSize(images[0])[0], 2500);
  assert.match(text, /Scaled to 7\d%: divide image positions by 0\.7\d+ /);
});

test('results tell where the time went when the settings ask for it', async () => {
  const tab = await b.open('/form');
  const file = path.join(b.chrome.home, 'config.json');
  const ask = () =>
    Promise.all([
      b.mcp.call('run', { tab, code: "await page.click('#c'); return 1" }),
      b.mcp.call('snapshot', { tab }),
    ]);
  for (const { text } of await ask()) assert.doesNotMatch(text, /Timing/);
  fs.writeFileSync(file, '{"timing":true}');
  try {
    for (const { text } of await ask()) assert.match(text, /\nTiming: \d+ ms/);
  } finally {
    fs.rmSync(file);
  }
});

test('a repeated snapshot shows only what changed', async () => {
  const tab = await b.open('/items');
  const first = (await b.mcp.call('snapshot', { tab })).text;
  assert.match(first, /Item 0/);
  assert.match(
    (await b.mcp.call('snapshot', { tab })).text,
    /Nothing changed since your snapshot \d+s ago/,
  );
  await b.mcp.run('await page.evaluate(() => change())', { tab });
  const second = (await b.mcp.call('snapshot', { tab })).text;
  assert.match(second, /Only what changed/);
  assert.match(second, /\n- .*heading "Item 0"/);
  assert.match(second, /\n\+ .*heading "Changed"/);
  assert.match(second, /\n {2}- main/, 'parents are shown');
  assert.doesNotMatch(second, /Item 5/);
  assert.ok(second.length < first.length / 3);
  const ref = /button "Buy 3" \[ref=(e\d+)\]/.exec(first)[1];
  assert.equal(await b.mcp.run(`return await page.textContent('${ref}')`, { tab }), 'Buy 3');
  const full = (await b.mcp.call('snapshot', { tab, full: true })).text;
  assert.match(full, /Item 5"/);
  assert.match((await b.mcp.call('snapshot', { tab, search: 'Item 7' })).text, /Item 7/);
  assert.match(await b.mcp.run('return await page.snapshot()', { tab }), /Item 5"/);
});

test('an open dialog is shown although the page is too long for a snapshot', async () => {
  const tab = await b.open('/covered');
  const closed = (await b.mcp.call('snapshot', { tab })).text;
  assert.match(closed, /… \d+ more characters/);
  assert.doesNotMatch(closed, /dialog|Pay now/i);

  await b.mcp.run("await page.evaluate(() => { layer.style.display = 'block'; })", { tab });
  const opened = (await b.mcp.call('snapshot', { tab })).text;
  assert.match(opened, /Only what changed/, 'the rest is not sent again');
  assert.match(opened, /\n\+ +- button "Pay now"/);

  const { text } = await b.mcp.call('snapshot', { tab, full: true, maxChars: null });
  assert.match(text, /\n- dialog "Confirm order"/);
  const [, ref] = /- dialog "Confirm order".*\n.*Pay 42.*\n.*button "Pay now" \[ref=(\w+)\]/.exec(
    text,
  );
  assert.ok(text.indexOf('Pay now') < text.indexOf('Paragraph 0-0'), 'before the page behind it');
  assert.ok(text.length < closed.length + 300, `${text.length} instead of ${closed.length}`);
  assert.match(await b.mcp.run('return await page.snapshot()', { tab }), /dialog "Confirm order"/);
  assert.equal(await b.mcp.run(`await page.click('${ref}'); return page.title()`, { tab }), 'paid');
});

test('a long hidden dialog does not push out the question in front of the page', async () => {
  const { text } = await b.mcp.call('snapshot', { tab: await b.open('/asked') });
  assert.match(text, /… \d+ more characters/);
  assert.match(text, /alertdialog "Delete\?".*\n\s*- button "Cancel"/);
});

test('of several long dialogs, the one in front can still be operated', async () => {
  const tab = await b.open('/stacked');
  const { text } = await b.mcp.call('snapshot', { tab });
  assert.match(text, /more characters/);
  const [, ref] = /button "Save" \[ref=(\w+)\]/.exec(text) ?? assert.fail(text.slice(-1000));
  assert.equal(
    await b.mcp.run(`await page.click('${ref}'); return page.title()`, { tab }),
    'saved 4',
  );
});

test('what a search finds in dialogs keeps its parents when it has to be cut', async () => {
  const tab = await b.open('/accounts');
  const { text } = await b.mcp.call('snapshot', { tab, search: 'Save', maxChars: 320 });
  assert.match(text, /… \d+ more characters/);
  const found = text.match(/button "Save"/g).length;
  const placed = /region "Account [AB]".*\n\s*- dialog "Settings".*\n\s*- button "Save"/g;
  assert.equal(text.match(placed)?.length, found, text);
});

test('more is shown on demand after the content was replaced at the same address', async () => {
  const tab = await b.open('/big?replaced');
  await b.mcp.call('snapshot', { tab, maxChars: 1000 });
  const replace = `await page.evaluate(() => { document.body.innerHTML = Array.from({length: 40}, (_, i) => '<button>Delete ' + i + '</button>').join(''); })`;
  await b.mcp.run(replace, { tab });
  const { text } = await b.mcp.call('snapshot', { tab, maxChars: 200 });
  assert.match(text, /Delete 0"/);
  assert.doesNotMatch(text, /Delete 15"/);
  assert.match((await b.mcp.call('snapshot', { tab, maxChars: 900 })).text, /Delete 15"/);
});

test('refs stay valid after a search and after a look at a part of the page', async () => {
  const tab = await b.open('/rows?refs');
  const { text } = await b.mcp.call('snapshot', { tab, full: true });
  const [, ref] = /button "Edit 303" \[ref=(\w+)\]/.exec(text);
  const read = () => b.mcp.run(`return await page.locator('${ref}').textContent()`, { tab });
  await b.mcp.call('snapshot', { tab, search: 'Row 850' });
  assert.equal(await read(), 'Edit 303');
  await b.mcp.call('snapshot', { tab, selector: '#far' });
  assert.equal(await read(), 'Edit 303');
  await b.mcp.run("await page.evaluate(() => document.querySelector('table').remove())", { tab });
  await assert.rejects(read(), /this ref is gone from the page/);
});

test('refs do not lead to an element that has become something else', async () => {
  const tab = await b.open('/reused');
  const read = async (args) => (await b.mcp.call('snapshot', { tab, ...args })).text;
  const refOf = (text, name) => new RegExp(`button "${name}" \\[ref=(\\w+)\\]`).exec(text)[1];
  const click = (ref) =>
    b.mcp.run(`await page.click('${ref}', { timeout: 300 }); return page.title()`, { tab });

  const view = refOf(await read({ full: true }), 'View');
  await b.mcp.run("await page.evaluate(() => { one.textContent = 'Remove'; })", { tab });
  const remove = refOf(await read({ full: true }), 'Remove');
  assert.notEqual(remove, view);
  await assert.rejects(click(view), /this ref is gone from the page/);
  assert.equal(await click(remove), 'hit Remove');

  // This one is in the part of a long list that a snapshot does not look at, so it has no new ref.
  const order = refOf(await read({ search: 'Delete order 42' }), 'Delete order 42');
  await read({ full: true });
  assert.equal(await click(order), 'hit Delete order 42', 'nothing has changed yet');
  await b.mcp.run(
    "await page.evaluate(() => [...list.children].forEach((row, i) => { row.textContent = 'Delete order ' + (i + 7); }))",
    { tab },
  );
  await read({ full: true });
  await assert.rejects(click(order), /this ref is gone from the page/);
  assert.equal(await b.mcp.run('return page.title()', { tab }), 'hit Delete order 42');
});

test('refs are not used for what an element has become since the snapshot', async () => {
  const tab = await b.open('/changing');
  const snapshot = async (client = b.mcp) =>
    (await client.call('snapshot', { tab, full: true })).text;
  const refOf = (text, name) =>
    text
      .split('\n')
      .flatMap((line) => (line.includes(name) ? (/\[ref=(\w+)\]/.exec(line)?.[1] ?? []) : []))[0];
  const run = (code) => b.mcp.run(`${code}; return page.title()`, { tab });

  let text = await snapshot();
  const [view, play, name] = ['"View"', '"Play"', '"Name"'].map((what) => refOf(text, what));
  const [many, wait, inner] = ['Delete (0)', '重新发送', 'Inner view'].map((what) =>
    refOf(text, what),
  );
  await run(
    "await page.evaluate(() => { view.textContent = 'Remove'; field.ariaLabel = 'Password'; many.textContent = 'Delete (12)'; wait.textContent = '重新发送 41s'; frames[0].document.querySelector('button').textContent = 'Inner remove'; })",
  );
  const changed =
    /the page has changed: \w+ was button "View" and is button "Remove" now, so nothing was done.*getByRole\('button', \{ name: 'Remove' \}\)/;
  await assert.rejects(run(`await page.click('${view}')`), changed);
  await assert.rejects(run(`await page.press('${view}', 'Enter')`), /was button "View"/);
  await assert.rejects(
    run(`await page.fill('${name}', 'x')`),
    /was textbox "Name" and is textbox "Password"/,
  );
  await assert.rejects(run(`await page.click('${inner}')`), /is button "Inner remove" now/);
  assert.equal(
    await run(`await page.textContent('${view}')`),
    'Changing',
    'reading is always possible',
  );
  // Numbers that only count do not make it another button.
  assert.equal(await run(`await page.click('${many}')`), 'many');
  assert.equal(await run(`await page.click('${wait}')`), 'sent');
  // What changes because the script has pressed it can be pressed again.
  const twice = `await page.click('${play}'); await page.click('${play}'); await page.click('${play}'); return page.textContent('${play}')`;
  assert.equal(await b.mcp.run(twice, { tab }), 'Pause');
  // That is for this script to know. Another one has read "Play" and would get the opposite.
  await assert.rejects(
    run(`await page.click('${play}')`),
    /was button "Play" and is button "Pause" now, so nothing was done/,
  );

  // Another page has other refs, whoever has read it, in the main document and in iframes.
  text = await snapshot();
  const old = [refOf(text, '"Remove"'), refOf(text, 'Inner remove')];
  await run("await page.reload(); await page.frameLocator('iframe').getByRole('button').waitFor()");
  const other = await new McpClient(b.port).connect();
  const fresh = await snapshot(other);
  const refs = [...fresh.matchAll(/\[ref=(\w+)\]/g)].map((match) => match[1]);
  for (const ref of old) {
    assert.ok(!refs.includes(ref), `${ref} is used again`);
    await assert.rejects(
      run(`await page.click('${ref}', { timeout: 200 })`),
      /this ref is gone from the page/,
    );
  }
  assert.equal(await run(`await page.click('${refOf(fresh, '"View"')}')`), 'hit View');
});

test('a ref of a page with very many elements does not lead into the next one', async () => {
  const tab = await b.open('/crowded');
  const { text } = await b.mcp.call('snapshot', { tab, search: 'button', maxChars: 300 });
  const [, ref] = /button "View" \[ref=(\w+)\]/.exec(text);
  await b.mcp.run(`await page.goto('${b.site.origin}/next')`, { tab });
  assert.match((await b.mcp.call('snapshot', { tab, full: true })).text, /button "Delete" \[ref=/);
  await assert.rejects(
    b.mcp.run(`await page.click('${ref}', { timeout: 300 })`, { tab }),
    /this ref is gone from the page/,
  );
  assert.equal(await b.mcp.run('return page.title()', { tab }), 'Next');
});

test('a script that has only touched an element does not vouch for it to others', async () => {
  const tab = await b.open('/changing?touched');
  const other = await new McpClient(b.port).connect();
  const rename = (name) =>
    b.mcp.run(`await page.evaluate(() => { view.textContent = '${name}'; })`, { tab });
  for (const [client, touch] of [
    [other, 'hover'],
    [other, 'click'],
    [b.mcp, 'hover'],
    [b.mcp, 'focus'],
  ]) {
    await rename('View');
    const { text } = await b.mcp.call('snapshot', { tab, full: true });
    const [, ref] = /button "View".*? \[ref=(\w+)\]/.exec(text);
    await client.run(`await page.locator('${ref}').${touch}()`, { tab });
    await rename('Remove');
    await b.mcp.run("await page.evaluate(() => { document.title = 'none'; })", { tab });
    await assert.rejects(
      b.mcp.run(`await page.click('${ref}')`, { tab }),
      /was button "View" and is button "Remove" now, so nothing was done/,
      touch,
    );
    assert.equal(await b.mcp.run('return page.title()', { tab }), 'none', touch);
  }
  await other.close();
});

test('a time on a button is what it is for, unless it runs', async () => {
  const tab = await b.open('/slots');
  const refs = async () => {
    const { text } = await b.mcp.call('snapshot', { tab, full: true });
    return [/"Book 10:30" \[ref=(\w+)\]/, /"重新发送 [\d:]+" \[ref=(\w+)\]/].map(
      (line) => line.exec(text)?.[1],
    );
  };
  const click = (ref) => b.mcp.run(`await page.click('${ref}'); return page.title()`, { tab });
  const [slot, again] = await refs();
  await b.mcp.run("await page.evaluate(() => { show(['17:45', '18:15']); start(); })", { tab });
  await assert.rejects(click(slot), /was button "Book 10:30" and is button "Book 17:45" now/);
  assert.equal(await b.mcp.run('return page.title()', { tab }), 'Slots');
  await b.mcp.run('await page.waitForTimeout(1500)', { tab });
  assert.equal(await click(again), 'sent');
});

test('a time that could have run by itself is watched before the button is pressed', async () => {
  const tab = await b.open('/slots?watched');
  const run = (code) => b.mcp.run(code, { tab });
  const click = (ref, options = '') =>
    run(`await page.click('${ref}'${options}); return page.title()`);
  const show = (time) => run(`await page.evaluate(() => { show(['${time}', '11:00']); })`);
  const refOf = async (name) => {
    const { text } = await b.mcp.call('snapshot', { tab, full: true });
    return new RegExp(`"${name}" \\[ref=(\\w+)\\]`).exec(text)?.[1] ?? assert.fail(text);
  };
  // Both are as far from the first time as a clock would have come until now.
  for (const next of ['00:10:30', '10:31']) {
    await show('10:30');
    const slot = await refOf('Book 10:30');
    await show(next);
    await assert.rejects(
      click(slot, ', {timeout: 300}'),
      new RegExp(`timed out after 300ms, .*"Book 10:30".*"Book ${next}"`),
    );
    await assert.rejects(
      click(slot),
      new RegExp(`was button "Book 10:30" and is button "Book ${next}" now, so nothing was done`),
    );
    // The same for a ref of a part of the page that the latest snapshot does not show.
    await b.mcp.call('snapshot', { tab, selector: '#again' });
    await assert.rejects(click(slot), /Take a new snapshot/);
    assert.equal(await run('return page.title()'), 'Slots', next);
  }
  // A countdown in the same name says nothing about the time that it is for.
  const change = (...times) =>
    run(
      `await page.evaluate((times) => times.forEach((time, i) => setTimeout(() => show([time, '11:00']), i * 800)), ${JSON.stringify(times)})`,
    );
  await show('10:30, 5:00 left');
  const held = await refOf('Book 10:30, 5:00 left');
  await change('10:31, 5:00 left', '10:31, 4:59 left', '10:31, 4:58 left', '10:31, 4:57 left');
  await assert.rejects(
    click(held),
    /was button "Book 10:30, 5:00 left" and is button "Book 10:31, /,
  );
  assert.equal(await run('return page.title()'), 'Slots');
  await show('10:30, 5:00 left');
  const same = await refOf('Book 10:30, 5:00 left');
  await change('10:30, 4:59 left', '10:30, 4:58 left');
  assert.match(await click(same), /^booked 10:30, 4:5\d left$/);
  const again = await refOf('重新发送 1:00');
  await run('await page.evaluate(() => start()); await page.waitForTimeout(1200)');
  await b.mcp.call('snapshot', { tab, selector: '#list' });
  assert.equal(await click(again), 'sent');
});

test('long lists are shortened in the page, and a search still finds everything in them', async () => {
  const tab = await b.open('/rows?long');
  const read = async (search) =>
    (await b.mcp.call('snapshot', { tab, full: true, search })).text.split('\n');
  const lines = await read();
  const rows = lines.flatMap((line) => /- cell "?Row (\d+)/.exec(line)?.[1] ?? []).map(Number);
  assert.deepEqual(rows, [...Array.from({ length: 15 }, (_, i) => 300 + i), 700]);
  assert.ok(lines.some((line) => line.includes('… 584 more row items; use search to find one')));
  assert.match((await read('Row 850')).join(), /cell "Row 850" \[ref=/);
  // The name of this button is the text of an element outside of the list.
  assert.match((await read('From elsewhere')).join(), /button "From elsewhere"/);
  assert.match((await read('Row 12')).join(), /Nothing on the page matches/);
  const [, ref] = /button "Edit 850" \[ref=(\w+)\]/.exec((await read('Edit 850')).join());
  assert.equal(
    await b.mcp.run(`return await page.locator('${ref}').textContent()`, { tab }),
    'Edit 850',
  );
});

test('a search finds names that are not written in the page as well', async () => {
  const tab = await b.open('/named');
  const find = async (search) =>
    [...(await b.mcp.call('snapshot', { tab, search })).text.matchAll(/button "(.*?)"/g)].map(
      (match) => match[1],
    );
  assert.deepEqual(await find('Confirm'), ['Confirm', 'Confirm']);
  assert.deepEqual(await find('Submit'), ['Submit all', 'Submit']);
  // A name from a label and a text, and one from a rule that a script has changed.
  assert.deepEqual(await find('Print order'), ['Print order', 'Print order']);
  // Languages without spaces have nothing between the parts of such a name.
  const orders = [3, 51, 52, 54, 55].map((i) => `打印订单 ${i}`);
  assert.deepEqual(await find('打印订单'), orders);
  assert.deepEqual(await find('Approved'), ['Approved']);
  const change = 'sheet.sheet.cssRules[2].style.content = \'"Approved"\'';
  await b.mcp.run(`await page.evaluate(() => { ${change}; })`, { tab });
  assert.deepEqual(await find('Approved'), ['Approved', 'xApproved']);
  // Cells with a heading from a stylesheet, as tables have it on phones.
  const { text } = await b.mcp.call('snapshot', { tab, search: 'Rebate' });
  assert.equal(text.match(/- row /g).length, 1, text);
  assert.match(text, /Rebate58/);
});

test('a search puts names together only where a label changes them', async () => {
  const inWorker = await workerOf(b.chrome);
  /** How often a search goes through the children of an element to put its text together. */
  const reads = async (extra) => {
    const tab = await b.open(`/hints?extra=${encodeURIComponent(extra)}`);
    const inPage = (func) =>
      inWorker(
        `chrome.scripting.executeScript({ target: { tabId: ${tab} }, func: ${func} }).then(([{ result }]) => result)`,
      );
    await inPage(`() => {
      const { get } = Object.getOwnPropertyDescriptor(Node.prototype, 'childNodes');
      globalThis.reads = 0;
      Object.defineProperty(Node.prototype, 'childNodes', {
        get() { globalThis.reads += 1; return get.call(this); },
      });
    }`);
    const { text } = await b.mcp.call('snapshot', { tab, full: true, search: 'Edit 250' });
    assert.match(text, /button "Edit 250"/);
    return inPage('() => globalThis.reads');
  };
  const plain = await reads('');
  assert.equal(await reads('title="A hint"'), plain, 'a hint on a text is not part of a name');
  // The row and the cell with the label, and none of the other 20 elements in the row.
  const labelled = await reads('aria-label="A label"');
  assert.ok(labelled > plain && labelled <= plain + 3 * 300, `${labelled} instead of ${plain}`);
});

test('the end of a long form is shown, whatever its rows are made of', async () => {
  for (const row of ['', 'div', 'li', 'div&component']) {
    const tab = await b.open(`/fields?row=${row}`);
    const { text } = await b.mcp.call('snapshot', { tab, full: true });
    assert.match(text, /button "Send it" \[ref=/, row);
    assert.match(text, /checkbox "I agree" \[ref=/, row);
    assert.match(text, /textbox "field 14"/, row);
    assert.match(text, /… 3[45] more \w+ items; use search to find one/, row);
    assert.doesNotMatch(text, /field (?:15|48)"/, row);
  }
});

test('what is special in a long list is shown, however similar its item looks', async () => {
  const tab = await b.open('/similar');
  const { text } = await b.mcp.call('snapshot', { tab, full: true });
  const shown = (role) =>
    [...text.matchAll(new RegExp(`- ${role} "([^"]*)"`, 'g'))].map((match) => match[1]);
  // Every row has a button, only the last one sends the form.
  assert.equal(shown('button').at(-1), 'Send it');
  assert.deepEqual(shown('spinbutton'), ['Amount']);
  assert.deepEqual(shown('searchbox'), ['Customer']);
  // Of the boxes, the first 15 and the checked one.
  assert.equal(shown('checkbox').length, 16);
  assert.match(text, /checkbox "choice 44" \[checked\]/);
  // Nothing is special about a choice that each row has.
  assert.equal(shown('radio').length, 30);
});

test('labels name the visible controls, also in iframes, without touching the page', async () => {
  const tab = await b.open(`/controls?port=${b.site.port}`);
  const loaded = "await page.waitForLoadState('load'); return await page.content()";
  const before = await b.mcp.run(loaded, { tab });
  const { text, images } = await b.mcp.call('screenshot', { tab, labels: true });
  assert.doesNotMatch(text, /Note/);
  assert.equal(images.length, 1);
  const labels = [...text.matchAll(/^(\w+) (button|link) "(.*)"$/gm)].map((m) => m.slice(1));
  assert.deepEqual(
    labels.map(([, role, name]) => `${role} ${name}`),
    ['button Icon only', 'link Link text', 'button Inside'],
  );
  assert.equal(await b.mcp.run('return await page.content()', { tab }), before);
  const [icon, , inside] = labels.map(([ref]) => ref);
  const code = `await page.click('${icon}'); await page.click('${inside}'); return [await page.textContent('${icon}'), await page.frameLocator('iframe').locator('button').textContent()]`;
  assert.deepEqual(await b.mcp.run(code, { tab }), ['hit', 'inner hit']);
});

test('labels say when an iframe is left out because it has not loaded', async () => {
  const tab = await b.open('/waits-for-frame');
  const { text } = await b.mcp.call('screenshot', { tab, labels: true });
  assert.match(text, /^\w+ button "Outside"$/m);
  assert.match(text, /^Note: 1 iframe has not loaded or does not answer, so its controls have no/m);
});

/** Edges of what has the colour of button labels between two positions from the left. */
const labelEdges = (tab, image, from, to) =>
  b.mcp.run(
    `return page.evaluate(async ([data, from, to]) => {
        const bitmap = await createImageBitmap(await (await fetch('data:image/jpeg;base64,' + data)).blob());
        const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
        context.drawImage(bitmap, 0, 0);
        const pixels = context.getImageData(from, 0, to - from, bitmap.height).data;
        let [left, top, right, bottom] = [Infinity, Infinity, 0, 0];
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] < 120 || pixels[i + 1] > 110) continue;
          const [x, y] = [from + ((i / 4) % (to - from)), Math.floor(i / 4 / (to - from))];
          [left, top, right, bottom] = [Math.min(left, x), Math.min(top, y), Math.max(right, x), Math.max(bottom, y)];
        }
        return [left, top, right, bottom];
      }, ${JSON.stringify([image.data, from, to])})`,
    { tab },
  );

test('labels are on the controls wherever the page is scrolled to', async () => {
  const tab = await b.open('/scrolled');
  for (const y of [0, 100, 1000]) {
    await b.mcp.run(`await page.evaluate(() => scrollTo(0, ${y}))`, { tab });
    const { text, images } = await b.mcp.call('screenshot', { tab, labels: true });
    assert.match(text, /button "Page"[\s\S]*button "Frame"/);
    // The name of the label is above the control.
    for (const [from, to, left] of [
      [250, 500, 300],
      [600, 850, 650],
    ]) {
      const [x, top, right, bottom] = await labelEdges(tab, images[0], from, to);
      const wanted = [left, 185, left + 99, 249];
      const off = [x, top, right, bottom].map((value, i) => Math.abs(value - wanted[i]));
      assert.ok(Math.max(...off) <= 2, `scrolled ${y}: ${[x, top, right, bottom]} for ${wanted}`);
    }
  }
});

test('every part of a very high window has its labels', async () => {
  const tab = await b.open('/high');
  const size = 'await page.setViewportSize({ width: 400, height: 4000 });';
  const code = `${size} await page.screenshot({ labels: true }); return page.evaluate(() => innerHeight)`;
  const { text, images } = await b.mcp.call('run', { tab, code });
  assert.match(text, /=> 4000/);
  assert.match(text, /2 images show the 4000px from top to bottom, 2000px each/);
  assert.equal(images.length, 2);
  // One button is at the top, one goes over from the first image into the second, one is below.
  const [first, second] = [
    await labelEdges(tab, images[0], 0, 300),
    await labelEdges(tab, images[1], 0, 300),
  ];
  assert.ok(first[1] >= 83 && first[1] <= 87 && first[3] >= 1974, `first image: ${first}`);
  assert.ok(second[1] < 26 && second[3] >= 1747 && second[3] <= 1751, `second image: ${second}`);
});

test('markdown is the article without menus and hidden parts', async () => {
  const tab = await b.open('/article');
  const text = await b.mcp.run('return await page.markdown()', { tab });
  assert.equal(
    text.replace(words(60), '…'),
    [
      '# Big _news_',
      '… with a link and `code`.',
      '## List',
      '1. One\n   - Nested\n2. Two',
      '| A | B |\n| --- | --- |\n| 1 | 2\\|3 |',
      '```js\nlet a = 1;\n  b();\n```',
      '> Quote',
    ].join('\n\n'),
  );
  const linked = await b.mcp.run('return await page.markdown({links: true, maxChars: 5000})', {
    tab,
  });
  assert.ok(linked.includes(`[link](${b.site.origin}/form)`));
  assert.equal(
    await b.mcp.run("return await page.locator('ol').markdown()", { tab }),
    '1. One\n   - Nested\n2. Two',
  );
});

test('pages with more documents in shadow DOM can be read as a whole', async () => {
  const tab = await b.open('/parts');
  const { text, isError } = await b.mcp.call('snapshot', { tab, full: true });
  assert.equal(isError, false, text);
  assert.match(text, /heading "Shell"[\s\S]*heading "Part"[\s\S]*In the part/);
  const code = `await expect(page).toHaveTitle('Parts'); await expect(page).toHaveURL(/parts/); return await page.snapshot({ search: 'In the part' })`;
  assert.match(await b.mcp.run(code, { tab }), /button "In the part"/);
  const inFrame = 'return await (await page.frames())[1].evaluate(() => document.title)';
  assert.equal(await b.mcp.run(inFrame, { tab: await b.open('/shows-parts') }), 'Parts');
});
