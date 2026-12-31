import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { useBrowser } from '../lib/setup.mjs';

const b = useBrowser(12412, {
  '/tricky': `<title>Tricky</title><div id=under style="position:absolute;inset:0;height:200px" onclick="strays++">under</div><button id=dodge style="position:absolute;top:20px" onmouseenter="this.style.top=this.style.top==='20px'?'150px':'20px'">Dodge</button><button id=quiet style="position:absolute;top:300px">Quiet</button>
    <script>window.strays=0;window.downs=0;for(const t of ['pointerdown','mousedown','pointerup','mouseup','click'])addEventListener(t,e=>{if(e.target.id==='quiet'){if(t==='pointerdown')downs++;e.stopImmediatePropagation()}},true)</script>`,
  '/events': `<title>Events</title><button id=b>B</button><input id=k><div id=h style="width:50px;height:50px;background:red"></div><pre id=log></pre>
    <script>const w=(e)=>log.textContent+=e.type+':'+(e.key??e.button)+(e.shiftKey?'+S':'')+(e.isTrusted?'':'!')+' ';
    for(const t of['click','dblclick','contextmenu','auxclick'])b.addEventListener(t,w);b.oncontextmenu=e=>e.preventDefault();k.addEventListener('keydown',w);h.addEventListener('mouseenter',()=>log.textContent+='hover ')</script>`,
  '/late': `<title>Late</title><div id=cover style="position:fixed;inset:0;background:#0005">Loading</div><button id=x disabled>Save</button><p id=r></p>
    <script>x.onclick=()=>r.textContent='saved';setTimeout(()=>x.disabled=false,200);setTimeout(()=>cover.remove(),400)</script>`,
  '/moving': `<title>Moving</title><style>@keyframes m{from{transform:translateX(0)}to{transform:translateX(400px)}}#m{animation:m .4s linear forwards}@keyframes p{50%{opacity:.5}}#p{animation:p 1s infinite}</style>
    <button id=m onclick="r.textContent='hit'">Go</button><button id=p onclick="r.textContent='pulse'">Pulse</button><p id=r></p>`,
  '/rich': `<title>Rich</title><div id=ed contenteditable>old <b>text</b></div><textarea id=ta>old</textarea><input id=d type=date><input id=num type=number value=1>
    <x-field></x-field><p id=v></p><script>customElements.define('x-field',class extends HTMLElement{constructor(){super();this.attachShadow({mode:'open'}).innerHTML='<label>Inside <input></label>'}});ed.oninput=()=>v.textContent=ed.innerText</script>`,
  '/drag': `<title>Drag</title><div id=a draggable=true style="width:60px;height:60px;background:red">A</div><div id=z style="width:120px;height:120px;border:1px solid">Drop</div>
    <div id=s style="position:relative;width:300px;height:20px;background:#ddd"><i id=t style="position:absolute;left:0;width:20px;height:20px;background:blue"></i></div>
    <script>a.ondragstart=e=>e.dataTransfer.setData('text','A!');z.ondragover=e=>e.preventDefault();z.ondrop=e=>{e.preventDefault();z.textContent='got '+e.dataTransfer.getData('text')};
    let on=false;t.onpointerdown=e=>{on=true;t.setPointerCapture(e.pointerId)};t.onpointermove=e=>{if(on)t.style.left=(e.clientX-s.getBoundingClientRect().x)+'px'};t.onpointerup=()=>on=false</script>`,
  '/dialogs': `<title>Dialogs</title><button id=al onclick="alert('hi');r.textContent='after alert'">A</button><button id=co onclick="r.textContent=confirm('sure?')">C</button><button id=pr onclick="r.textContent=prompt('name?')">P</button><p id=r></p>`,
  '/files': `<title>Files</title><label id=lb>Pick <input id=f type=file multiple hidden></label><a id=dl href="/report.csv" download>Export</a><p id=r></p>
    <script>f.onchange=async()=>{r.textContent=(await Promise.all([...f.files].map(async x=>x.name+'='+await x.text()))).join(',')}</script>`,
  '/report.csv': (_u, _q, res) => {
    res.setHeader('content-type', 'text/csv');
    res.setHeader('content-disposition', 'attachment; filename="report.csv"');
    res.end('a,b\n1,2\n');
  },
  // A new row arrives on top just as the mouse does, so another row's button moves under it.
  '/live-list': `<title>Live list</title><style>#list div,#list button{height:32px}</style><input id=note onblur="log.push('focus to '+event.relatedTarget?.textContent)"><div id=list></div>
    <script>window.log=[];const row=(name)=>{const d=document.createElement('div');d.innerHTML='<button>Delete '+name+'</button>';return d};
    list.append(...['a','b','c','d'].map(row));list.addEventListener('mouseover',()=>list.prepend(row('new')),{once:true});
    list.addEventListener('click',e=>log.push(e.target.closest('button')?.textContent??'gap'));note.focus()</script>`,
  // Pressing Submit takes the focus from the field; the message that then appears pushes Submit away.
  '/validate': `<title>Validate</title><style>#error:not(:empty){height:60px}</style><input id=mail onblur="error.textContent=this.value.includes('@')?'':'Invalid address'"><div id=error></div><button id=submit onclick="submits++">Submit</button><script>window.submits=0</script>`,
  '/menu': `<title>Menu</title><button id=menu>Menu</button><div id=layer hidden style="position:fixed;inset:0"></div><script>window.opened=0;menu.onpointerdown=()=>{opened++;layer.hidden=false}</script>`,
  // Like an application that keeps the panels of its other tabs in the page.
  '/panels': `<title>Panels</title><div hidden><button>Search</button><i>Old</i><i>Old</i></div><div style="visibility:hidden"><button>Search</button></div>
    <div><button onclick="r.textContent='searched'">Search</button><b>Two</b><b>Two</b></div>
    ${'<p style="display:none"><input value=hidden placeholder=DB></p>'.repeat(11)}<p><input value=shown placeholder=DB></p><p id=r></p>`,
  // A helper floats over the middle of the window, where an element is after it was scrolled into view.
  '/floating': `<title>Floating</title><style>body{margin:0}#bar{position:fixed;top:0;left:0;right:0;height:80px;background:#ddd}#helper{position:fixed;left:0;top:35%;width:200px;height:30%;background:#0a0}#box{height:300px;overflow:auto;margin-top:900px}</style>
    <div style="height:2000px"></div><button id=page onclick="log.push('page')">In the page</button><div id=box><div style="height:900px"></div><button id=inner onclick="log.push('box')">In a box</button><div style="height:900px"></div></div><div style="height:2000px"></div>
    <div id=bar>Bar</div><div id=helper>Helper</div><script>window.log=[]</script>`,
  // What is below something that moves along with it cannot be reached by scrolling.
  '/under': `<title>Under</title><div style="height:2000px"></div><div style="position:relative"><button id=x>Below</button><div style="position:absolute;inset:0;background:#0a0">Lid</div></div><div style="height:2000px"></div>`,
  // A message that is gone soon, over a list that scrolls.
  '/toast': `<title>Toast</title><style>body{margin:0;height:5000px}#toast{position:fixed;left:0;top:0;width:300px;height:100px;background:#0a0}</style><button id=x style="margin-top:20px" onclick="log.push('clicked at '+scrollY)">Save</button><div id=toast>Saved</div>
    <script>window.log=[];addEventListener('scroll',()=>log.push('scrolled'));setTimeout(()=>toast.remove(),+location.hash.slice(1))</script>`,
  '/scroll': `<title>Scroll</title><div style="height:3000px"></div><button id=low onclick="r.textContent='low'">Low</button><p id=r></p>`,
});

test('clicks are trusted and support buttons, counts and modifiers', async () => {
  const log = await b.mcp.run(
    `await page.click('#b'); await page.dblclick('#b'); await page.click('#b',{button:'right'}); await page.click('#b',{button:'middle'}); await page.click('#b',{modifiers:['Shift']}); await page.hover('#h'); return (await page.textContent('#log')).trim()`,
    { tab: await b.open('/events') },
  );
  assert.equal(
    log,
    'click:0 click:0 click:0 dblclick:0 contextmenu:2 auxclick:2 auxclick:1 click:0+S hover',
  );
});

test('keys, chords and typing', async () => {
  const code = `await page.fill('#k',''); await page.locator('#k').pressSequentially('aB1!é'); await page.press('#k','ArrowLeft'); await page.keyboard.press('Backspace'); await page.keyboard.type('z');
    const value = await page.inputValue('#k'); await page.press('#k','ControlOrMeta+a'); await page.keyboard.press('Delete'); return [value, await page.inputValue('#k')]`;
  assert.deepEqual(await b.mcp.run(code, { tab: await b.open('/events') }), ['aB1zé', '']);
});

test('Enter submits a form', async () => {
  const tab = await b.open('/form');
  assert.match(
    await b.mcp.run(
      "await page.fill('#i0','enter'); await page.press('#i0','Enter'); return await page.textContent('#ok')",
      { tab },
    ),
    /^enter\|/,
  );
});

test('a click waits for a disabled and covered button', async () => {
  assert.equal(
    await b.mcp.run(
      "await page.reload(); await page.click('#x'); return await page.textContent('#r')",
      { tab: await b.open('/late') },
    ),
    'saved',
  );
});

test('a covered element names what covers it', async () => {
  const { text } = await b.mcp.call('run', {
    code: "await page.reload(); await page.click('#x',{timeout:250})",
    tab: await b.open('/late'),
  });
  assert.match(text, /cover|disabled|not enabled/);
});

test('an element below something that floats is scrolled out from under it', async () => {
  const tab = await b.open('/floating');
  const code = `await page.reload(); await page.click('#page'); await page.click('#inner'); return page.evaluate(() => log)`;
  const started = Date.now();
  assert.deepEqual(await b.mcp.run(code, { tab }), ['page', 'box']);
  assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);
});

test('the page stays where it is when scrolling would not help', async () => {
  const tab = await b.open('/under');
  const code = `const at = () => page.evaluate(() => scrollY); await page.locator('#x').scrollIntoViewIfNeeded(); const before = await at();
    const message = await page.click('#x', {timeout: 1200}).then(() => 'clicked', (e) => e.message); return [message, before > 0, (await at()) - before]`;
  const [message, isScrolled, moved] = await b.mcp.run(code, { tab });
  assert.match(message, /Lid.* covers the element/);
  assert.deepEqual([isScrolled, moved], [true, 0]);
});

test('a message that is gone soon is waited for without scrolling', async () => {
  const tab = await b.open('/toast#250');
  const code = "await page.reload(); await page.click('#x'); return page.evaluate(() => log)";
  assert.deepEqual(await b.mcp.run(code, { tab }), ['clicked at 0']);
});

test('moving elements are clicked where they stop, pulsing ones at once', async () => {
  const code =
    "await page.reload(); await page.click('#m'); const a = await page.textContent('#r'); await page.click('#p'); return [a, await page.textContent('#r')]";
  assert.deepEqual(await b.mcp.run(code, { tab: await b.open('/moving') }), ['hit', 'pulse']);
});

test('rich text, textarea, date, number and shadow DOM', async () => {
  const code = `await page.fill('#ed','new 内容'); await page.fill('#ta','l1\\nl2'); await page.fill('#d','2026-12-28'); await page.fill('#num','42'); await page.getByLabel('Inside').fill('shadow');
    return [await page.textContent('#v'), await page.inputValue('#ta'), await page.inputValue('#d'), await page.inputValue('#num'), await page.getByLabel('Inside').inputValue()]`;
  assert.deepEqual(await b.mcp.run(code, { tab: await b.open('/rich') }), [
    'new 内容',
    'l1\nl2',
    '2026-12-28',
    '42',
    'shadow',
  ]);
});

test('HTML5 and pointer-based dragging', async () => {
  const code = `await page.dragAndDrop('#a','#z'); const dropped = await page.textContent('#z');
    const s = await page.locator('#s').boundingBox(); await page.mouse.move(s.x+5,s.y+5); await page.mouse.down(); await page.mouse.move(s.x+150,s.y+5); await page.mouse.up();
    return [dropped, await page.evaluate(() => Math.round(parseFloat(document.getElementById('t').style.left)))]`;
  assert.deepEqual(await b.mcp.run(code, { tab: await b.open('/drag') }), ['got A!', 150]);
});

test('dialogs never block and follow onDialog', async () => {
  const code = `const read = () => page.textContent('#r'); const out = [];
    await page.click('#al'); out.push(await read()); await page.click('#co'); out.push(await read());
    await page.onDialog('accept','Ann'); await page.click('#co'); out.push(await read()); await page.click('#pr'); out.push(await read());
    return [...out, (await page.dialogs()).length]`;
  assert.deepEqual(await b.mcp.run(code, { tab: await b.open('/dialogs') }), [
    'after alert',
    'false',
    'true',
    'Ann',
    4,
  ]);
});

test('what a script says about dialogs holds for one tab', async () => {
  const code = `const other = await tabs.open(page.url(), { newTab: true });
    const ask = (tab) => tab.evaluate(() => [confirm('sure?'), prompt('name?')]);
    await page.onDialog('accept', 'one');
    const answers = [await ask(page), await ask(other)];
    await other.onDialog('accept', 'two');
    answers.push(await ask(page), await ask(other));
    return [...answers, (await page.dialogs()).length, (await other.dialogs()).map((d) => d.action)]`;
  assert.deepEqual(await b.mcp.run(code, { tab: await b.open('/dialogs') }), [
    [true, 'one'],
    [false, null],
    [true, 'one'],
    [true, 'two'],
    4,
    ['dismiss', 'dismiss', 'accept', 'accept'],
  ]);
});

test('uploads through a hidden input, and refuses bad paths', async () => {
  const folder = path.join(b.chrome.home, 'files');
  const file = path.join(folder, 'note.txt');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(file, 'hello');
  const tab = await b.open('/files');
  assert.equal(
    await b.mcp.run(
      `await page.setInputFiles('#f', ${JSON.stringify(file)}); await page.waitForFunction(() => r.textContent); return await page.textContent('#r')`,
      { tab },
    ),
    'note.txt=hello',
  );
  assert.match(
    (
      await b.mcp.call('run', {
        code: `await page.setInputFiles('#f', ${JSON.stringify(path.join(folder, 'none'))})`,
        tab,
      })
    ).text,
    /File not found/,
  );
  assert.match(
    (
      await b.mcp.call('run', {
        code: `await page.setInputFiles('#f','http://127.0.0.1:${b.port}/health')`,
        tab,
      })
    ).text,
    /non-public address/,
  );
});

test('downloads return the saved file', async () => {
  const file = await b.mcp.run("return await page.waitForDownload(() => page.click('#dl'))", {
    tab: await b.open('/files'),
  });
  assert.equal(fs.readFileSync(file.path, 'utf8'), 'a,b\n1,2\n');
});

test('popups become pages', async () => {
  const code =
    "const p = await page.waitForPopup(() => page.click('#blank')); await p.fill('#i0','in popup'); const v = await p.inputValue('#i0'); await p.close(); return [v, new URL(p.url()).pathname]";
  assert.deepEqual(await b.mcp.run(code, { tab: await b.open('/link') }), ['in popup', '/form']);
});

test('an element that cannot be hit is an error, and swallowed events do not cause a second click', async () => {
  const tab = await b.open('/tricky');
  const { text, isError } = await b.mcp.call('run', {
    tab,
    code: "await page.click('#dodge', { timeout: 300 })",
  });
  assert.ok(isError);
  // The reason is that of the last attempt, and a busy browser sometimes drops input for a moment.
  assert.match(
    text,
    /timed out after 300ms, (.*moving away.*<div id="under"|the page received no input)/,
  );
  assert.equal(await b.mcp.run('return await page.evaluate(() => strays)', { tab }), 0);
  const code = "await page.click('#quiet'); return await page.evaluate(() => window.downs)";
  assert.equal(await b.mcp.run(code, { tab }), 1);
});

test('a row that arrives at the last moment does not make the click hit its neighbour', async () => {
  const code =
    "await page.getByRole('button', { name: 'Delete c' }).click(); return await page.evaluate(() => log)";
  // Neither the click nor the focus may go to "Delete b", which was under the mouse at first.
  assert.deepEqual(await b.mcp.run(code, { tab: await b.open('/live-list') }), [
    'focus to Delete c',
    'Delete c',
  ]);
});

test('a button that moves away between press and release is reported as not clicked', async () => {
  const tab = await b.open('/validate');
  const { text, isError } = await b.mcp.call('run', {
    tab,
    code: "await page.fill('#mail', 'nobody'); await page.click('#submit')",
  });
  assert.ok(isError, text);
  assert.match(text, /click "#submit": the element was pressed but not clicked/);
  const code =
    "const before = await page.evaluate(() => submits); await page.click('#submit'); return [before, await page.evaluate(() => submits)]";
  assert.deepEqual(await b.mcp.run(code, { tab }), [0, 1]);
});

test('a press that opens something over the element counts as a click', async () => {
  assert.equal(
    await b.mcp.run("await page.click('#menu'); return await page.evaluate(() => opened)", {
      tab: await b.open('/menu'),
    }),
    1,
  );
});

test('elements below the fold are scrolled to', async () => {
  assert.equal(
    await b.mcp.run("await page.click('#low'); return await page.textContent('#r')", {
      tab: await b.open('/scroll'),
    }),
    'low',
  );
});

test('locators: strictness, filters, roles, refs and evaluate', async () => {
  const tab = await b.open('/big');
  assert.match(
    (await b.mcp.call('run', { code: "await page.click('button')", tab })).text,
    /strict mode violation/,
  );
  const code = `const row = page.locator('section').filter({ hasText: /^Item 7D/ });
    return [await row.getByRole('button').innerText(), await page.getByRole('button',{name:'Buy 12',exact:true}).count(), await page.locator('h3').last().textContent(), await row.locator('a').evaluate((e, n) => e.href.split('#')[1] + n, '!'), await page.locator('h3').evaluateAll((all) => all.length)]`;
  assert.deepEqual(await b.mcp.run(code, { tab }), ['Buy 7', 1, 'Item 599', '7!', 600]);
});

test('several matches: the error says which are hidden, and how to get the visible one', async () => {
  const tab = await b.open('/panels');
  const fail = async (code) => {
    const { text, isError } = await b.mcp.call('run', { code, tab });
    assert.ok(isError, text);
    return text;
  };
  const hint = /Only one of them is visible: \.filter\(\{visible: true\}\) picks it\./;

  const search = await fail("await page.getByText('Search', {exact: true}).click()");
  assert.match(search, /resolved to 3 elements/);
  assert.match(search, /^ +1\) <button>Search<\/button> aka .* \(hidden\)$/m);
  assert.match(search, /^ +2\) <button>Search<\/button> aka .* \(hidden\)$/m);
  assert.match(search, /^ +3\) <button .*>Search<\/button> aka .*(?<!\(hidden\))$/m);
  assert.match(search, hint);
  // What the error advises works.
  const code = `await page.getByText('Search', {exact: true}).filter({visible: true}).click();
    return [await page.textContent('#r'), await page.getByPlaceholder('DB').filter({visible: true}).inputValue()]`;
  assert.deepEqual(await b.mcp.run(code, { tab }), ['searched', 'shown']);

  // The visible one counts also when it comes after those that are listed; reading says it, too.
  const field = await fail("return await page.getByPlaceholder('DB').inputValue()");
  assert.match(field, /resolved to 12 elements/);
  assert.equal(field.match(/\(hidden\)$/gm).length, 10);
  assert.match(field, hint);

  // Without a single visible one there is nothing to advise.
  const visible = await fail("await page.click('b')");
  assert.doesNotMatch(visible, /hidden|visible/);
  const hidden = await fail("await page.textContent('i')");
  assert.equal(hidden.match(/\(hidden\)$/gm).length, 2);
  assert.doesNotMatch(hidden, /visible/);
});

test('snapshot refs can be clicked, and stale ones explain themselves', async () => {
  const tab = await b.open('/late');
  const { text } = await b.mcp.call('snapshot', { tab, search: 'Save' });
  const ref = /button "Save".*\[ref=(e\d+)\]/.exec(text)[1];
  assert.equal(
    await b.mcp.run(`await page.click('${ref}'); return await page.textContent('#r')`, { tab }),
    'saved',
  );
  assert.match(
    (await b.mcp.call('run', { code: `await page.reload(); await page.click('${ref}')`, tab }))
      .text,
    /Take a new snapshot/,
  );
});

test('snapshots shorten long lists, are limited and searchable', async () => {
  const tab = await b.open('/big');
  const full = await b.mcp.call('snapshot', { tab });
  assert.match(full.text, /… 585 more generic items/);
  const short = await b.mcp.call('snapshot', { tab, maxChars: 500, full: true });
  assert.ok(short.text.length < 800);
  assert.match(short.text, /more characters/);
  const found = await b.mcp.call('snapshot', { tab, search: 'Buy 599' });
  assert.match(found.text, /button "Buy 599"/);
  assert.ok(found.text.length < 600, found.text);
});
