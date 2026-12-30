import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { useBrowser } from '../lib/setup.mjs';

const b = useBrowser(12435, {
  '/login':
    "<title>Login</title><input id=u><button id=in onclick=\"if(confirm('Remember?'))location='/home'\">Sign in</button>",
  '/home': '<title>Home</title><h1>Welcome</h1>',
});
const CARD = 'mcp-chrome-pro-handoff';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Play the user's part through a separate connection.
 * @param {string} path Page whose tab the user looks at.
 */
async function user(path) {
  const { targetInfos } = await b.chrome.cdp('Target.getTargets');
  const { targetId } = targetInfos.find((t) => t.url.endsWith(path));
  const { sessionId } = await b.chrome.cdp('Target.attachToTarget', { targetId, flatten: true });
  const cdp = (method, params) => b.chrome.cdp(method, params, sessionId);
  const evaluate = async (expression) =>
    (await cdp('Runtime.evaluate', { expression, returnByValue: true })).result?.value;
  return {
    cdp,
    evaluate,
    /** Wait until the card is on a page with a certain title. */
    async sees(title) {
      const ready = `document.title === '${title}' && !!document.getElementById('${CARD}')`;
      while (!(await evaluate(ready).catch(() => false))) await sleep(20);
    },
    /** Press a button of the card, which is in a closed shadow root. */
    async clickCard(button) {
      const { root } = await cdp('DOM.getDocument', { depth: -1, pierce: true });
      const find = (node, name) => {
        if (node.attributes?.join(' ') === `class ${name}`) return node;
        for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
          const found = find(child, name);
          if (found) return found;
        }
      };
      const { model } = await cdp('DOM.getBoxModel', { nodeId: find(root, button).nodeId });
      const [x, y] = [model.content[0] + 5, model.content[1] + 5];
      for (const type of ['mousePressed', 'mouseReleased'])
        await cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    },
  };
}

test('the request survives navigations and leaves dialogs to the user', async () => {
  const tab = await b.open('/login');
  const code =
    "await page.handoff('Please sign in', {selector: '#u'}); return [page.url().slice(-5), await page.textContent('h1'), (await page.dialogs()).length]";
  const result = b.mcp.run(code, { tab, timeoutMs: 100_000 });
  const person = await user('/login');
  await person.sees('Login');
  const active = await person.evaluate('document.visibilityState');
  assert.equal(active, 'visible', 'the tab is in front');
  await person.cdp('Page.enable');
  // Not awaited: the confirm dialog holds the evaluation until the user answers.
  const signIn = person.evaluate("document.getElementById('in').click()");
  await sleep(300);
  await person.cdp('Page.handleJavaScriptDialog', { accept: true });
  await signIn;
  await person.sees('Home');
  // The page itself cannot press the button.
  await person.evaluate(`document.getElementById('${CARD}').click()`);
  await person.clickCard('done');
  assert.deepEqual(await result, ['/home', 'Welcome', 0]);
  assert.equal(await person.evaluate(`!!document.getElementById('${CARD}')`), false);
});

test('Cancel is an error, and so is a run that gives the user no time', async () => {
  const tab = await b.open('/home');
  const short = await b.mcp.call('run', { tab, code: "await page.handoff('Help')" });
  assert.match(short.text, /pass timeoutMs: 300000/);
  const code = "await page.handoff('Help')";
  const cancelled = b.mcp.call('run', { tab, code, timeoutMs: 100_000 });
  const person = await user('/home');
  await person.sees('Home');
  await person.clickCard('close');
  const { text, isError } = await cancelled;
  assert.ok(isError);
  assert.match(text, /The user pressed Cancel/);
});

test('a user who takes longer than one call is waited for with the next ones', async () => {
  const config = path.join(b.chrome.home, 'config.json');
  fs.writeFileSync(config, '{"callSeconds":5}');
  try {
    const tab = await b.open('/home');
    const code = "await page.handoff('Take your time'); return page.title()";
    const { text, isError } = await b.mcp.call('run', { tab, code, timeoutMs: 300_000 });
    assert.equal(isError, false);
    assert.match(text, /It was in handoff/);
    const id = /\{"resume": "(\w+)"\}/.exec(text)[1];
    const person = await user('/home');
    await person.sees('Home');
    const result = b.mcp.run(undefined, { resume: id });
    await sleep(300);
    await person.clickCard('done');
    assert.equal(await result, 'Home');
  } finally {
    fs.rmSync(config);
  }
});
