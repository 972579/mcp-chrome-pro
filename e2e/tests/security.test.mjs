import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { repoRoot } from '../lib/chrome.mjs';
import { McpClient } from '../lib/mcp.mjs';
import { useBrowser } from '../lib/setup.mjs';

const b = useBrowser(12425, {
  '/upload': '<title>Upload</title><input type=file id=f>',
  '/login': `<title>Login</title><button id=go onclick="fetch('/api/login?token=URL-SECRET',{method:'POST',headers:{'x-auth-token':'HEADER-SECRET'},body:'user=ann&password=BODY-SECRET'}).then(r=>r.text()).then(t=>document.title=t)">Go</button>`,
  '/api/login': (_url, _request, response) => {
    response.setHeader('content-type', 'application/json');
    response.setHeader('x-auth-token', 'HEADER-SECRET');
    response.end('{"user":"ann","access_token":"JSON-SECRET"}');
  },
});
const LOGIN =
  "await page.click('#go'); await page.waitForFunction(() => document.title !== 'Login')";

/** Write a file outside every folder that uploads may come from. */
function secretFile() {
  const file = path.join(b.chrome.profile, 'id_rsa');
  fs.writeFileSync(file, 'PRIVATE');
  return file;
}

/** Id of the tab that shows an address, as soon as it does. */
async function tabWith(url) {
  for (const end = Date.now() + 5000; ;) {
    const { text } = await b.mcp.call('tabs');
    const line = text.split('\n').find((entry) => entry.endsWith(`  ${url}`));
    if (line) return Number(/\d+/.exec(line)[0]);
    assert.ok(Date.now() < end, text);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('files outside the allowed folders cannot be uploaded', async () => {
  const tab = await b.open('/upload');
  const file = secretFile();
  const code = `await page.setInputFiles('#f', ${JSON.stringify(file)}); return await page.evaluate(() => f.files[0].text())`;
  const { text, isError } = await b.mcp.call('run', { code, tab });
  assert.ok(isError);
  assert.match(text, /not allowed, only from/);
  assert.equal(await b.mcp.run('return await page.evaluate(() => f.files.length)', { tab }), 0);

  // The user allows the folder while everything is running.
  const config = path.join(b.chrome.home, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ uploadDirs: [b.chrome.profile] }));
  assert.equal(await b.mcp.run(code, { tab }), 'PRIVATE');
  fs.rmSync(config);
});

test('local files and extension pages cannot be opened or read', async () => {
  const file = pathToFileURL(secretFile()).href;
  const popup = `chrome-extension://${b.chrome.extensionId}/popup.html`;
  const start = await b.open('/upload');
  for (const url of [file, `view-source:${file}`, popup]) {
    for (const result of [
      await b.mcp.call('snapshot', { url }),
      await b.mcp.call('screenshot', { url }),
      await b.mcp.call('tabs', { action: 'open', url }),
      await b.mcp.call('run', { code: `await page.goto(${JSON.stringify(url)})`, tab: start }),
      await b.mcp.call('run', { code: `await tabs.open(${JSON.stringify(url)})`, tab: start }),
    ]) {
      assert.ok(result.isError, url);
      assert.match(result.text, /cannot be opened or read/);
    }
  }
  // Tabs that the user opened are closed to scripts as well, but can be listed, left and closed.
  for (const url of [file, popup]) {
    await b.chrome.cdp('Target.createTarget', { url });
    const tab = await tabWith(url);
    for (const result of [
      await b.mcp.call('snapshot', { tab }),
      await b.mcp.call('screenshot', { tab }),
      await b.mcp.call('run', { code: 'return await page.evaluate(() => 1)', tab }),
      await b.mcp.call('run', { code: 'return await page.content()', tab }),
      await b.mcp.call('run', { code: 'await page.screenshot()', tab }),
      await b.mcp.call('run', { code: 'await page.network.start()', tab }),
      await b.mcp.call('run', {
        code: `const p = await tabs.use(${tab}); return await p.evaluate(() => 1)`,
        tab: start,
      }),
    ]) {
      assert.ok(result.isError, result.text);
      assert.match(result.text, /cannot be opened or read/);
      assert.equal(result.images.length, 0);
    }
    const left = `await page.goto('${b.site.origin}/upload'); return await page.title()`;
    assert.equal(await b.mcp.run(left, { tab }), 'Upload');
    assert.ok(!(await b.mcp.call('tabs', { action: 'close', tab })).isError);
  }
});

test('saving never replaces a file, and a recording survives a bad name', async () => {
  const tab = await b.open('/upload');
  const file = path.join(b.chrome.profile, 'settings.json');
  fs.writeFileSync(file, 'keep');
  const shot = await b.mcp.call('screenshot', { tab, path: file });
  assert.ok(shot.isError);
  assert.match(shot.text, /already exists/);
  const name = JSON.stringify(file);
  const [errors, saved] = await b.mcp.run(
    `const errors = []; const failed = (e) => void errors.push(e.message);
    await page.gif.start(); await page.gif.stop({ path: ${name} }).catch(failed); const gif = await page.gif.stop();
    await page.trace.start(); await page.trace.stop({ path: ${name} }).catch(failed); const trace = await page.trace.stop();
    return [errors, [gif.path, trace.path]]`,
    { tab },
  );
  assert.equal(errors.length, 2);
  for (const error of errors) assert.match(error, /already exists/);
  for (const recording of saved) assert.ok(fs.statSync(recording).size > 0);
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
});

test('recorded requests contain no credentials', async () => {
  const tab = await b.open('/login');
  const requests = await b.mcp.run(
    `await page.network.start(); ${LOGIN}; return await page.network.stop({ bodies: true })`,
    { tab },
  );
  assert.equal(requests.length, 1);
  const [{ url, requestBody, requestHeaders, responseHeaders, body }] = requests;
  assert.ok(!JSON.stringify(requests).includes('SECRET'), JSON.stringify(requests));
  assert.match(url, /token=\[hidden\]$/);
  assert.equal(requestBody, 'user=ann&password=[hidden]');
  assert.equal(requestHeaders['x-auth-token'], '[hidden]');
  assert.equal(responseHeaders['x-auth-token'], '[hidden]');
  assert.deepEqual(JSON.parse(body), { user: 'ann', access_token: '[hidden]' });
  // What a script asks for by name stays usable; only the headers are hidden.
  const response = await b.mcp.run(
    "const r = await page.waitForResponse('/api/login', () => page.click('#go')); return [r.json().access_token, r.headers()['x-auth-token']]",
    { tab },
  );
  assert.deepEqual(response, ['JSON-SECRET', '[hidden]']);
});

test('a recording belongs to the client that started it and ends with it', async () => {
  const tab = await b.open('/login');
  const [first, second] = [
    await new McpClient(b.port).connect(),
    await new McpClient(b.port).connect(),
  ];
  const start = 'await page.network.start(); await page.gif.start(); await page.trace.start()';
  await first.run(start, { tab });
  const refused = async (code, pattern) =>
    assert.match((await second.call('run', { code, tab })).text, pattern);
  await refused('return await page.network.stop()', /not running on this tab/);
  await refused('return await page.gif.stop()', /No recording is running/);
  await refused('return await page.trace.stop()', /No trace is running/);
  await refused('await page.network.start()', /Another client is recording/);
  await first.close();

  await second.run(LOGIN, { tab });
  await refused('return await page.network.stop({ bodies: true })', /not running on this tab/);
  // Everything the first client left behind has been stopped, so it can start again.
  await second.run(start, { tab });
  const end =
    'const r = await page.network.stop(); return [r.length, (await page.gif.stop()).path, (await page.trace.stop()).path]';
  const [count, ...files] = await second.run(end, { tab });
  assert.equal(count, 0);
  for (const file of files) assert.ok(fs.existsSync(file));
  await second.close();
});

test('the user can require a token while clients are connected', async () => {
  const cli = path.join(repoRoot, 'packages/bridge/dist/cli.js');
  /** Run the command line tool against this test's bridge. */
  const run = (args, input) =>
    new Promise((resolve) => {
      const env = {
        ...process.env,
        MCP_CHROME_PRO_HOME: b.chrome.home,
        MCP_CHROME_PRO_PORT: String(b.port),
      };
      const child = spawn(process.execPath, [cli, ...args], { env });
      let output = '';
      child.stdout.on('data', (data) => {
        output += data;
        if (input && output.includes('"id":2')) child.stdin.end();
      });
      child.once('exit', (code) => resolve({ code, output }));
      if (input) child.stdin.write(input.map((message) => `${JSON.stringify(message)}\n`).join(''));
    });
  const status = async (headers) =>
    (await fetch(b.mcp.url, { method: 'POST', headers, body: '{}' })).status;

  const on = await run(['auth', 'on']);
  assert.equal(on.code, 0);
  const token = /Bearer ([\w-]{43})/.exec(on.output)[1];
  assert.ok((await run(['auth', 'on'])).output.includes(token), 'switching on twice keeps it');
  assert.equal(await status({}), 401);
  assert.equal(await status({ authorization: 'Bearer wrong' }), 401);
  assert.equal(await status({ authorization: `Bearer ${token}` }), 400);
  await assert.rejects(b.mcp.call('tabs'), /requires a token/);

  const params = {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'e2e', version: '0' },
  };
  const { output } = await run(
    ['stdio'],
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tabs', arguments: {} } },
    ],
  );
  assert.match(output, /"id":2/);
  assert.doesNotMatch(output, /isError":true/);

  // The popup offers the token to the user; a script cannot open the popup, see above.
  const { targetId } = await b.chrome.cdp('Target.createTarget', {
    url: `chrome-extension://${b.chrome.extensionId}/popup.html`,
  });
  const { sessionId } = await b.chrome.cdp('Target.attachToTarget', { targetId, flatten: true });
  // Empty while the page is still loading and has no body.
  const popupText = async () =>
    (
      await b.chrome.cdp(
        'Runtime.evaluate',
        { expression: 'document.body.innerText.replace(/\\s+/g, " ")', returnByValue: true },
        sessionId,
      )
    ).result.value ?? '';
  const until = async (check) => {
    for (const end = Date.now() + 8000; !check(await popupText());) {
      assert.ok(Date.now() < end, await popupText());
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  await until((text) => text.includes(`Bearer ${token}`));

  assert.equal((await run(['auth', 'off'])).code, 0);
  assert.equal(await status({}), 400);
  assert.ok(!(await b.mcp.call('tabs')).isError);
  await until((text) => text.includes('/mcp') && !text.includes('Bearer'));
});
