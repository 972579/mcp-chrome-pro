import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { McpClient } from '../lib/mcp.mjs';
import { fakeNpm } from '../lib/npm.mjs';
import { openPopup } from '../lib/popup.mjs';
import { useBrowser } from '../lib/setup.mjs';

const npm = fakeNpm();
npm.publish({ latest: '9.0.0', error: 'permission denied' });
const pages = {
  '/inner': '<title>Inner</title><input id=n>',
  // One iframe in the process of the page and one of another site.
  '/outer': (url, _request, response) =>
    response.end(
      `<title>Outer</title><iframe id=near src="/inner"></iframe><iframe id=far src="http://localhost:${url.searchParams.get('port')}/inner"></iframe>`,
    ),
};
const b = useBrowser(12436, pages, { packageRoot: npm.packageRoot, managed: true });
after(() => npm.remove());

const versions = (extension, bridge = extension) =>
  `document.getElementById('versions').textContent === 'Extension ${extension} · Bridge ${bridge}'`;
const { version } = JSON.parse(fs.readFileSync(path.join(npm.packageRoot, 'package.json'), 'utf8'));
const hostPid = () => fs.readFileSync(path.join(b.chrome.home, 'host.pid'), 'utf8');

/** Wait until the extension reloaded, which closes the popup, and show the new one. */
async function reopened(popup) {
  for (const end = Date.now() + 15_000; await popup.isOpen();) {
    if (Date.now() > end) assert.fail(await popup.evaluate('document.body.innerText'));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return openPopup(b.chrome);
}

test('a failed update says what to do and leaves the old version working', async () => {
  const popup = await openPopup(b.chrome);
  await popup.press('Update to 9.0.0');
  await popup.shows('The update did not work.');
  await popup.shows('permission denied');
  await popup.shows('npm install -g mcp-chrome-pro@9.0.0');
  await popup.until(versions(version));
  assert.equal(await b.mcp.run('return 1 + 1'), 2);
  await popup.close();
});

test('opening the popup again does not ask npm again', async () => {
  const checks = () => npm.calls().filter(([command]) => command === 'view').length;
  const before = checks();
  const popup = await openPopup(b.chrome);
  await popup.until(versions(version));
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(checks(), before);
  await popup.press('Check for updates');
  await popup.press('Update to 9.0.0');
  assert.equal(checks(), before + 1);
  await popup.shows('permission denied');
  await popup.close();
});

test('the popup says in a few lines what is new, as text and not as markup', async () => {
  const lines = `[...document.querySelectorAll('#update .notes li')].map((li) => li.textContent)`;
  let popup = await openPopup(b.chrome);
  // The version was published without notes so far.
  await popup.press('Check for updates');
  await popup.shows('Version 9.0.0 is available.');
  assert.deepEqual(await popup.evaluate(lines), []);

  const en = ['Waits <b>less</b>', 'Finds more', 'Third', 'Fourth', 'Fifth is too much'];
  npm.publish({ latest: '9.0.0', notes: { version: '9.0.0', en, zh: ['更快'] } });
  await popup.press('Check for updates');
  await popup.shows('Finds more');
  assert.deepEqual(await popup.evaluate(lines), en.slice(0, 4));
  await popup.close();

  // They are kept with the result of the check, and are there at once the next time.
  const checks = npm.calls().length;
  popup = await openPopup(b.chrome);
  await popup.shows('Finds more');
  assert.equal(npm.calls().length, checks);
  await popup.close();
});

test('the popup is never higher than Chrome allows, however long the notes are', async () => {
  const wide = Array(4).fill('宽'.repeat(100));
  npm.publish({ latest: '9.0.0', notes: { version: '9.0.0', en: wide, zh: wide } });
  const popup = await openPopup(b.chrome);
  const sees = (selector) => `document.querySelector('${selector}')?.checkVisibility() === true`;
  /** Chrome makes popups at most 600 px high, and lets those that need more scroll as a whole. */
  const assertFits = async (what) => {
    const [height, missing] = await popup.evaluate(
      '[document.body.getBoundingClientRect().height, Math.max(...[...document.body.children].map((part) => part.scrollHeight - part.clientHeight))]',
    );
    assert.ok(height <= 600 && missing === 0, `${what}: ${height} px and ${missing} px more`);
  };
  await popup.press('Check for updates');
  await popup.shows('宽宽');
  await assertFits('the notes');
  assert.equal(await popup.evaluate(sees('.window')), false, 'the settings are folded');

  await popup.evaluate("document.querySelector('#content summary').click()");
  await popup.until(`${sees('.window')} && !(${sees('.notes')}) && ${sees('#update .primary')}`);
  for (const index of [0, 1, 2]) {
    await popup.evaluate(`document.querySelectorAll('[role=tab]')[${index}].click()`);
    await assertFits(`the settings of client ${index + 1}`);
  }
  // What the user has opened stays open when the popup is made anew.
  await popup.press('Check for updates');
  await popup.until("!document.getElementById('check-update').disabled");
  assert.equal(await popup.evaluate(`${sees('.window')} && !(${sees('.notes')})`), true);

  await popup.evaluate("document.querySelector('#update summary').click()");
  await popup.until(`${sees('.notes')} && !(${sees('.window')})`);
  await popup.close();
});

test('one click updates the bridge and the extension', async () => {
  npm.publish({ latest: '9.0.0' });
  const pid = hostPid();
  let popup = await openPopup(b.chrome);
  await popup.press('Check for updates');
  await popup.press('Update to 9.0.0');
  popup = await reopened(popup);
  await popup.until(versions('9.0.0'));
  assert.notEqual(hostPid(), pid);
  await popup.press('Check for updates');
  await popup.shows('Up to date');
  const install = npm.calls().findLast(([command]) => command === 'install');
  assert.deepEqual(install.slice(0, 3), ['install', '--global', 'mcp-chrome-pro@9.0.0']);
  assert.equal(await (await new McpClient(b.port).connect()).run('return 1 + 1'), 2);
  await popup.close();
});

test('an update waits for consent while a script runs, and then lets no other one start', async () => {
  npm.publish({ latest: '9.1.0', ms: 1500 });
  // The update before ended the first session; `open` uses this one, too.
  b.mcp = await new McpClient(b.port).connect();
  const tab = await b.open('/');
  const script = b.mcp
    .call('run', { code: 'await page.waitForTimeout(20000)', tab, timeoutMs: 30_000 })
    .catch((error) => error);
  let popup = await openPopup(b.chrome);
  await popup.press('Check for updates');
  await popup.press('Update to 9.1.0');
  await popup.shows('A script is running. The update would stop it.');
  await popup.until(versions('9.0.0'));
  assert.ok(!npm.calls().some((args) => args.includes('mcp-chrome-pro@9.1.0')));

  await popup.press('Update anyway');
  await popup.shows('Updating…');
  const refused = await (await new McpClient(b.port).connect()).call('tabs');
  assert.match(refused.text, /is being updated/);
  popup = await reopened(popup);
  await popup.until(versions('9.1.0'));
  await script;
  assert.equal(await (await new McpClient(b.port).connect()).run('return 1 + 1'), 2);
});

// The engine of the old version stays in open pages. It used to take the messages by which the new
// one finds out which document an iframe shows, so such iframes did not answer until a reload.
test('iframes used before an update still answer after it, without a reload of the page', async () => {
  npm.publish({ latest: '9.2.0' });
  b.mcp = await new McpClient(b.port).connect();
  const tab = await b.open(`/outer?port=${b.site.port}`);
  const fill = `for (const id of ['near', 'far']) await page.frameLocator('#' + id).locator('#n').fill('kept ' + id)`;
  await b.mcp.run(fill, { tab });
  let popup = await openPopup(b.chrome);
  await popup.press('Check for updates');
  await popup.press('Update to 9.2.0');
  popup = await reopened(popup);
  await popup.until(versions('9.2.0'));

  const client = await new McpClient(b.port).connect();
  const read = `const values = []; for (const id of ['near', 'far']) values.push(await page.frameLocator('#' + id).locator('#n').inputValue());
    return [...values, (await page.frames()).length]`;
  assert.deepEqual(await client.run(read, { tab }), ['kept near', 'kept far', 3]);
  await popup.close();
});

test('a script counts as running also between two calls', async () => {
  npm.publish({ latest: '9.3.0' });
  const config = path.join(b.chrome.home, 'config.json');
  fs.writeFileSync(config, '{"callSeconds":5}');
  try {
    b.mcp = await new McpClient(b.port).connect();
    const code = "await page.waitForTimeout(40000); return 'end'";
    const { text } = await b.mcp.call('run', { code, tab: await b.open('/'), timeoutMs: 60_000 });
    const id = /"resume": "(\w+)"/.exec(text)[1];
    const popup = await openPopup(b.chrome);
    await popup.press('Check for updates');
    await popup.press('Update to 9.3.0');
    await popup.shows('A script is running. The update would stop it.');
    await popup.close();
    assert.equal((await b.mcp.call('run', { stop: id })).isError, false);
    assert.ok(!npm.calls().some((args) => args.includes('mcp-chrome-pro@9.3.0')));
  } finally {
    fs.rmSync(config, { force: true });
  }
});
