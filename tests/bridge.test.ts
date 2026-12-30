import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createToken,
  loadConfig,
  parsePort,
  readToken,
  saveSettings,
} from '../packages/bridge/src/config';
import {
  extensionVersion,
  removeExtension,
  syncExtension,
} from '../packages/bridge/src/extension-folder';
import { checkFile, checkTarget, safeName, saveFile } from '../packages/bridge/src/files';
import { countScripts } from '../packages/bridge/src/host';
import { hostManifest, knownBrowsers } from '../packages/bridge/src/install';
import { readMessages, writeMessage } from '../packages/bridge/src/native-messaging';
import {
  createPinnedLookup,
  downloadPublicUrl,
  isPublicIpAddress,
} from '../packages/bridge/src/network-security';
import { configPath, dataDir, downloadsDir, filesDir } from '../packages/bridge/src/paths';
import { createHttpServer, isAuthorized, refuseReason } from '../packages/bridge/src/server';
import { restoreBrowserEvents } from '../packages/bridge/src/trace';
import {
  findNpm,
  installation,
  installUpdate,
  npmPrefix,
  npmReason,
  readNotes,
} from '../packages/bridge/src/update';
import { releaseNotes } from '../packages/bridge/package.json';

/** Runs before the imports, so that no test reads or changes the settings of this computer. */
const home = vi.hoisted(() => {
  const folder = `${process.env.TMPDIR ?? '/tmp'}/mcp-home-${process.pid}-${Date.now()}`;
  process.env.MCP_CHROME_PRO_HOME = folder;
  delete process.env.MCP_CHROME_PRO_PORT;
  delete process.env.MCP_CHROME_PRO_ALLOWED_ORIGINS;
  return folder;
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe('request checks', () => {
  const check = (headers: object, allowed: string[] = []) =>
    refuseReason(headers as never, 12307, allowed);
  it('accepts local clients', () => {
    expect(check({ host: '127.0.0.1:12307' })).toBeUndefined();
    expect(check({ host: 'localhost:12307' })).toBeUndefined();
  });
  it('refuses rebound host names and other ports', () => {
    expect(check({ host: 'evil.example:12307' })).toBe('Host not allowed');
    expect(check({ host: '127.0.0.1:80' })).toBe('Host not allowed');
    expect(check({})).toBe('Host not allowed');
  });
  it('refuses every web origin unless it was allowed', () => {
    const host = '127.0.0.1:12307';
    for (const origin of [
      'https://evil.example',
      'http://localhost:3000',
      'null',
      'chrome-extension://abc',
    ]) {
      expect(check({ host, origin })).toBe('Origin not allowed');
    }
    expect(
      check({ host, origin: 'http://localhost:3000' }, ['http://localhost:3000']),
    ).toBeUndefined();
  });
});

describe('settings', () => {
  afterEach(() => fs.rmSync(configPath, { force: true }));

  it('live in the folder made for this test', () => expect(dataDir).toBe(home));
  it('have defaults without a file, and no token', () => {
    expect(loadConfig()).toMatchObject({ port: 12_307, uploadDirs: [downloadsDir] });
    expect(readToken()).toBeUndefined();
  });
  it('are changed one by one, and only the user can read them', () => {
    saveSettings({ port: 12_400 });
    fs.chmodSync(configPath, 0o644);
    saveSettings({ token: 'abc' });
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toEqual({ port: 12_400, token: 'abc' });
    if (process.platform !== 'win32') expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    expect(readToken()).toBe('abc');
    saveSettings({ token: undefined });
    expect(readToken()).toBeUndefined();
    expect(loadConfig().port).toBe(12_400);
    expect(fs.readdirSync(dataDir)).toEqual(['config.json']);
  });
  it('limit how long a call takes, with sense', () => {
    for (const [callSeconds, callMs] of [
      [undefined, 45_000],
      [20, 20_000],
      [1, 5000],
      [9999, 280_000],
      ['20', 45_000],
      [null, 45_000],
    ]) {
      saveSettings({ callSeconds });
      expect(loadConfig().callMs, String(callSeconds)).toBe(callMs);
    }
  });
  it('never count as "no token" when they are broken', () => {
    fs.mkdirSync(dataDir, { recursive: true });
    for (const text of ['{"token":"abc"', '', '[]', '{"token":""}', '{"token":5}', 'null']) {
      fs.writeFileSync(configPath, text);
      expect(readToken, text).toThrow('Access is closed');
      expect(loadConfig().port).toBe(12_307);
    }
    fs.writeFileSync(configPath, '{"token":"abc"');
    expect(() => saveSettings({ port: 1 })).toThrow('Cannot change');
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{"token":"abc"');
  });
});

describe('authentication', () => {
  let token: string | undefined;
  let url = '';
  const server = createHttpServer({
    // The Host check needs the real port, which is known once the server listens.
    get port() {
      return (server.address() as AddressInfo).port;
    },
    version: '1',
    allowedOrigins: [],
    token: () => {
      if (token === 'broken') throw new Error('Access is closed');
      return token;
    },
    callTool: async () => ({ content: [{ type: 'text', text: 'ran' }] }),
    onCallCancelled: () => undefined,
    onSessionClosed: () => undefined,
    isExtensionConnected: () => true,
  });
  beforeEach(async () => {
    token = undefined;
    if (!server.listening)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());

  const post = (body: object, headers: Record<string, string> = {}) =>
    fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
    });
  const clientInfo = { name: 'test', version: '1' };
  const initialize = {
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo },
  };

  it('is off without a token', async () => {
    expect((await post(initialize)).status).toBe(200);
    expect(await (await fetch(`${url}/health`)).json()).toMatchObject({ auth: false });
  });
  it('lets only clients with the token in', async () => {
    token = createToken();
    for (const authorization of [
      '',
      'Bearer',
      'Bearer x',
      token,
      `Basic ${token}`,
      `Bearer ${token}x`,
    ])
      expect((await post(initialize, { authorization })).status, authorization).toBe(401);
    const refused = await post(initialize);
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toBe('Bearer');
    expect(await refused.text()).not.toContain(token);
    expect((await post(initialize, { authorization: `Bearer ${token}` })).status).toBe(200);
    expect(await (await fetch(`${url}/health`)).json()).toMatchObject({ ok: true, auth: true });
  });
  it('cuts off sessions that started before it was switched on', async () => {
    const session = (await post(initialize)).headers.get('mcp-session-id')!;
    const call = { method: 'tools/call', params: { name: 'tabs', arguments: {} } };
    expect(await (await post(call, { 'mcp-session-id': session })).text()).toContain('ran');
    token = 'abc';
    expect((await post(call, { 'mcp-session-id': session })).status).toBe(401);
    const allowed = { 'mcp-session-id': session, authorization: 'bearer abc' };
    expect(await (await post(call, allowed)).text()).toContain('ran');
  });
  it('lets nobody in while the settings are broken', async () => {
    token = 'broken';
    expect((await post(initialize)).status).toBe(503);
  });
  it('still refuses web pages that know the token', async () => {
    token = 'abc';
    const headers = { origin: 'https://evil.example', authorization: 'Bearer abc' };
    expect((await post(initialize, headers)).status).toBe(403);
  });
  it('makes a new token every time', () => {
    expect(createToken()).toMatch(/^[\w-]{43}$/);
    expect(createToken()).not.toBe(createToken());
    expect(isAuthorized(undefined, 'abc')).toBe(false);
  });
});

describe('scripts that an update would cut off', () => {
  it('are those of calls and those between two calls', async () => {
    let calls = 1;
    expect(
      await countScripts(
        () => calls,
        async () => 2,
      ),
    ).toBe(3);
    // A call that comes while the extension is asked counts, too.
    calls = 0;
    const count = countScripts(
      () => calls,
      async () => {
        calls = 1;
        return 0;
      },
    );
    expect(await count).toBe(1);
  });
  it('are assumed when the extension does not say', async () => {
    const calls = () => 0;
    const silent = () => Promise.reject(new Error('unattended timed out after 3000ms'));
    expect(await countScripts(calls, silent)).toBe(1);
    // Older ones do not know the question, and have no such scripts.
    const old = () => Promise.reject(new Error('Unknown method unattended'));
    expect(await countScripts(calls, old)).toBe(0);
  });
});

describe('native messaging', () => {
  it('reads messages split and joined in any way', () => {
    const stream = new PassThrough();
    const messages = [{ a: 1 }, { text: '中文 '.repeat(5000) }, { b: [2] }];
    messages.forEach((message) => writeMessage(stream, message));
    const bytes = stream.read() as Buffer;
    for (const size of [1, 3, 7, 1000, bytes.length]) {
      const input = new PassThrough();
      const received: unknown[] = [];
      readMessages(input, (message) => received.push(message));
      for (let i = 0; i < bytes.length; i += size) input.emit('data', bytes.subarray(i, i + size));
      expect(received).toEqual(messages);
    }
  });
  it('refuses messages Chrome would drop', () => {
    expect(() => writeMessage(new PassThrough(), 'x'.repeat(1024 * 1024))).toThrow('1 MB');
  });
});

describe('downloads for uploads', () => {
  it('knows public addresses', () => {
    expect(['8.8.8.8', '2606:4700::1111'].map(isPublicIpAddress)).toEqual([true, true]);
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '169.254.169.254',
      '192.168.0.1',
      '100.64.0.1',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      'x',
    ]) {
      expect(isPublicIpAddress(ip), ip).toBe(false);
    }
  });
  it('checks every redirect', async () => {
    const resolver = vi.fn(async (host: string) => [
      { address: host === 'ok.example' ? '8.8.8.8' : '127.0.0.1', family: 4 as const },
    ]);
    const request = vi.fn(async () => ({
      status: 302,
      location: 'http://inside.example/',
      body: Buffer.alloc(0),
    }));
    await expect(downloadPublicUrl('https://ok.example/f', { resolver, request })).rejects.toThrow(
      'non-public address',
    );
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('refuses other schemes and credentials', async () => {
    await expect(downloadPublicUrl('file:///etc/passwd')).rejects.toThrow('Only HTTP');
    await expect(downloadPublicUrl('https://u:p@ok.example/')).rejects.toThrow('Credentials');
  });
  it('pins the connection to the checked address', () => {
    const callback = vi.fn();
    const lookup = createPinnedLookup('ok.example', { address: '8.8.8.8', family: 4 });
    lookup('ok.example', {}, callback);
    lookup('other.example', {}, callback);
    expect(callback.mock.calls[0]).toEqual([null, '8.8.8.8', 4]);
    expect(callback.mock.calls[1][0]).toBeInstanceOf(Error);
  });
});

describe('files', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-files-'));
  it('makes names safe', () => {
    expect(safeName('../../etc/passwd', 'x')).toBe('passwd');
    expect(safeName('C:\\a\\b.txt', 'x')).toBe('b.txt');
    expect(safeName('..', 'x')).toBe('x');
    expect(safeName(undefined, 'x')).toBe('x');
  });
  it('saves only media and traces to chosen paths', async () => {
    const target = path.join(folder, 'deep', 'a.png');
    expect(await saveFile({ name: target, base64: 'aGk=' })).toEqual({ path: target });
    expect(fs.readFileSync(target, 'utf8')).toBe('hi');
    await expect(saveFile({ name: path.join(folder, '.zshrc'), base64: '' })).rejects.toThrow(
      'Cannot save',
    );
  });
  it('never replaces a file, and says so before the content is made', async () => {
    const target = path.join(folder, 'settings.json');
    fs.writeFileSync(target, 'keep');
    const link = path.join(folder, 'link.png');
    fs.symlinkSync(path.join(folder, 'not-there-yet.png'), link);
    for (const name of [target, link]) {
      await expect(saveFile({ name, base64: 'aGk=' })).rejects.toThrow('already exists');
      await expect(checkTarget({ name })).rejects.toThrow('already exists');
    }
    expect(fs.readFileSync(target, 'utf8')).toBe('keep');
    expect(fs.existsSync(path.join(folder, 'not-there-yet.png'))).toBe(false);
    await expect(checkTarget({ name: path.join(folder, '.zshrc') })).rejects.toThrow('Cannot save');
    await expect(checkTarget({ name: path.join(folder, 'new.png') })).resolves.toBeNull();
    await expect(checkTarget({ name: 'recording.gif' })).resolves.toBeNull();
  });

  describe('uploads', () => {
    const allowed = path.join(folder, 'allowed');
    const write = (...parts: string[]) => {
      const file = path.join(...parts);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
      return file;
    };
    const check = (file: string, folders = [allowed]) => checkFile({ path: file }, folders);

    it('come from allowed folders and the files folder', async () => {
      const file = write(allowed, 'deep', 'a.txt');
      expect(await check(file)).toEqual({ path: fs.realpathSync(file) });
      const own = write(filesDir, 'x', 'trace.json');
      expect(await check(own, [])).toEqual({ path: fs.realpathSync(own) });
    });
    it('are refused from anywhere else, whether the file exists or not', async () => {
      for (const file of [
        write(folder, 'id_rsa'),
        write(folder, 'allowed-not', 'a.txt'),
        path.join(folder, 'missing'),
        `${allowed}/../id_rsa`,
        '/etc/hosts',
      ])
        await expect(check(file), file).rejects.toThrow('not allowed, only from');
    });
    it('do not follow links out of an allowed folder', async () => {
      const link = path.join(allowed, 'innocent.txt');
      fs.symlinkSync(write(folder, 'secret'), link);
      await expect(check(link)).rejects.toThrow('not allowed');
      fs.symlinkSync(folder, path.join(allowed, 'out'));
      await expect(check(path.join(allowed, 'out', 'secret'))).rejects.toThrow('not allowed');
    });
    it('never come from the folder with the token', async () => {
      await expect(check(write(configPath), [path.dirname(dataDir)])).rejects.toThrow(
        'not allowed',
      );
      fs.rmSync(configPath);
    });
    it('must be files with an absolute path', async () => {
      await expect(check('relative.txt')).rejects.toThrow('absolute path');
      await expect(check(path.join(allowed, 'deep'))).rejects.toThrow('Not a file');
      await expect(check(path.join(allowed, 'none'))).rejects.toThrow('File not found');
    });
  });
});

it('reads port numbers', () => {
  expect(['12307', 80, '', undefined, 'x', 0, 70_000, 1.5].map(parsePort)).toEqual([
    12_307,
    80,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

it('registers only this extension', () => {
  expect(hostManifest('/x/host.sh')).toMatchObject({
    type: 'stdio',
    path: '/x/host.sh',
    allowed_origins: [expect.stringMatching(/^chrome-extension:\/\/[a-p]{32}\/$/)],
  });
  expect(knownBrowsers('darwin', '/Users/a')[0].root).toBe(
    '/Users/a/Library/Application Support/Google/Chrome',
  );
  expect(knownBrowsers('win32')[0].registry).toContain('HKCU');
});

describe('restoreBrowserEvents', () => {
  const commit = {
    name: 'CommitLoad',
    ph: 'X',
    ts: 20,
    pid: 7,
    args: { data: { frame: 'F', url: 'http://a/', isOutermostMainFrame: true } },
  };
  it('derives navigation details from page events', () => {
    const events = restoreBrowserEvents([
      {
        name: 'navigationStart',
        ph: 'R',
        ts: 10,
        args: { frame: 'F', data: { documentLoaderURL: '' } },
      },
      commit,
    ]);
    expect(events.map((event) => event.name)).toEqual([
      'TracingStartedInBrowser',
      'FrameCommittedInBrowser',
      'navigationStart',
      'CommitLoad',
    ]);
    expect(events[0]).toMatchObject({
      ts: 10,
      args: { data: { frames: [{ frame: 'F', processId: 7 }] } },
    });
    expect(events[2].args!.data!.documentLoaderURL).toBe('http://a/');
  });
  it('leaves complete traces alone', () => {
    const events = [{ name: 'TracingStartedInBrowser', ph: 'I', ts: 1 }, commit];
    expect(restoreBrowserEvents(events)).toBe(events);
  });
});

describe('the folder of the extension', () => {
  let folder: string;
  let source: string;
  let target: string;
  /** Write an extension of a version, with one more file named after it. */
  const extension = (at: string, version: string) => {
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, 'manifest.json'), JSON.stringify({ version }));
    fs.writeFileSync(path.join(at, `${version}.js`), '');
  };
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-extension-'));
    source = path.join(folder, 'package');
    target = path.join(folder, 'home/extension');
    extension(source, '1.1.0');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(folder, { recursive: true, force: true });
  });
  /** Everything next to the folder; drafts and old versions must not stay. */
  const around = () => fs.readdirSync(path.dirname(target));

  it('is created, and left alone while the version is the same', () => {
    expect(syncExtension(source, target)).toBe('created');
    expect(extensionVersion(target)).toBe('1.1.0');
    expect(syncExtension(source, target)).toBe('unchanged');
    expect(around()).toEqual(['extension']);
  });
  it('is replaced as a whole by another version, older ones included', () => {
    for (const version of ['1.0.0', '2.0.0']) {
      fs.rmSync(target, { recursive: true, force: true });
      extension(target, version);
      expect(syncExtension(source, target)).toBe('updated');
      expect(fs.readdirSync(target).sort()).toEqual(['1.1.0.js', 'managed.json', 'manifest.json']);
    }
    expect(around()).toEqual(['extension']);
  });
  it('keeps the old version when the new one cannot take its place', () => {
    extension(target, '1.0.0');
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.new')) throw new Error('locked');
      rename(from, to);
    });
    expect(() => syncExtension(source, target)).toThrow('locked');
    expect(extensionVersion(target)).toBe('1.0.0');
    expect(around()).toEqual(['extension']);
  });
  it('is never put in place of something else', () => {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'notes.txt'), 'mine');
    expect(() => syncExtension(source, target)).toThrow('contains something else');
    removeExtension(target);
    expect(fs.readdirSync(target)).toEqual(['notes.txt']);
  });
  it('is only deleted when the bridge made it', () => {
    extension(target, '1.0.0');
    removeExtension(target);
    expect(fs.existsSync(target)).toBe(true);
    syncExtension(source, target);
    removeExtension(target);
    expect(fs.existsSync(target)).toBe(false);
  });
});

describe('updates', () => {
  let folder: string;
  beforeEach(() => (folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-npm-'))));
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));
  /** Create files and folders below the test folder; a path that ends with a slash is a folder. */
  const make = (...files: string[]) => {
    for (const file of files) {
      const full = path.join(folder, file);
      fs.mkdirSync(file.endsWith('/') ? full : path.dirname(full), { recursive: true });
      if (!file.endsWith('/')) fs.writeFileSync(full, '{}');
    }
  };
  const place = (root: string, platform: NodeJS.Platform = 'darwin') => ({
    root: path.join(folder, root),
    node: path.join(folder, 'node/bin/node'),
    platform,
  });

  it('are automatic for packages that npm installed globally', () => {
    make('lib/node_modules/mcp-chrome-pro/', 'lib/node_modules/npm/bin/npm-cli.js');
    const here = place('lib/node_modules/mcp-chrome-pro');
    expect(npmPrefix(here)).toBe(folder);
    expect(installation('1.2.3', here)).toEqual({
      automatic: true,
      command: 'npm install -g mcp-chrome-pro@1.2.3',
    });
    make('AppData/npm/node_modules/mcp-chrome-pro/');
    expect(npmPrefix(place('AppData/npm/node_modules/mcp-chrome-pro', 'win32'))).toBe(
      path.join(folder, 'AppData/npm'),
    );
  });
  it.each([
    ['a checkout', 'work/packages/bridge', []],
    ['pnpm', 'g/5/.pnpm/mcp-chrome-pro@1.0.0/node_modules/mcp-chrome-pro', []],
    ['yarn', 'yarn/global/node_modules/mcp-chrome-pro', ['yarn/global/package.json']],
    ['a project called lib', 'lib/node_modules/mcp-chrome-pro', ['lib/package.json']],
  ])('are left to the user for %s', (_name, root, files) => {
    make(`${root}/`, 'node/lib/node_modules/npm/bin/npm-cli.js', ...files);
    for (const platform of ['darwin', 'win32'] as const) {
      if (platform === 'win32' && root.includes('.pnpm')) continue;
      expect(npmPrefix(place(root, platform))).toBeUndefined();
    }
    const { automatic, command } = installation('1.2.3', place(root));
    expect(automatic).toBe(false);
    expect(command).toBe(
      `${root.includes('.pnpm') ? 'pnpm add' : 'npm install'} -g mcp-chrome-pro@1.2.3`,
    );
  });
  it('need the administrator when the folder is not writable', () => {
    make('lib/node_modules/mcp-chrome-pro/', 'lib/node_modules/npm/bin/npm-cli.js');
    fs.chmodSync(path.join(folder, 'lib/node_modules'), 0o500);
    expect(installation('1.2.3', place('lib/node_modules/mcp-chrome-pro'))).toEqual({
      automatic: false,
      command: 'sudo npm install -g mcp-chrome-pro@1.2.3',
    });
    fs.chmodSync(path.join(folder, 'lib/node_modules'), 0o700);
  });
  it('use the npm next to the package, or else the one of Node.js', () => {
    const here = place('lib/node_modules/mcp-chrome-pro');
    expect(findNpm(here)).toBeUndefined();
    make('node/lib/node_modules/npm/bin/npm-cli.js');
    expect(findNpm(here)).toBe(path.join(folder, 'node/lib/node_modules/npm/bin/npm-cli.js'));
    make('lib/node_modules/npm/bin/npm-cli.js');
    expect(findNpm(here)).toBe(path.join(folder, 'lib/node_modules/npm/bin/npm-cli.js'));
  });
  it('are refused for anything but a newer version', async () => {
    for (const version of ['0.0.1', 'latest', '99.0.0 --registry=http://evil.example', '--force'])
      await expect(installUpdate(version), version).rejects.toThrow('is not newer than');
  });
  it('bring a few short lines about the new version', () => {
    const notes = { en: ['One', 'Two'], zh: ['一', '二'] };
    expect(readNotes({ version: '1.1.0', ...notes })).toEqual(notes);
    // A language that was left out gets the lines of the other one.
    expect(readNotes({ zh: ['一'] })).toEqual({ en: ['一'], zh: ['一'] });
    // Whatever was published, the popup only gets what it has room for.
    const long = readNotes({ en: [' a\n b ', 5, '', null, 'x'.repeat(300), 'c', 'd', 'e'] })!.en;
    expect(long).toEqual(['a b', `${'x'.repeat(99)}…`, 'c', 'd']);
    for (const nothing of [undefined, null, 'text', 5, [], {}, { en: 'text' }, { en: [], zh: [] }])
      expect(readNotes(nothing)).toBeUndefined();
  });
  it('have notes in the package that fit into the popup in both languages', () => {
    const { en, zh } = releaseNotes;
    expect(readNotes(releaseNotes)).toEqual({ en, zh });
    expect(zh).toHaveLength(en.length);
  });
  it('report the reason that npm gave', () => {
    const output =
      'npm warn old\nnpm error code ETARGET\nnpm error notarget No matching version\nnpm error A complete log of this run can be found in: /x/_logs/1.log\n';
    expect(npmReason(output)).toBe('code ETARGET notarget No matching version');
    expect(npmReason('Segmentation fault')).toBe('');
  });
});
