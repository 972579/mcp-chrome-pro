import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { parsePort } from '../packages/bridge/src/config';
import { checkFile, safeName, saveFile } from '../packages/bridge/src/files';
import { hostManifest, knownBrowsers } from '../packages/bridge/src/install';
import { readMessages, writeMessage } from '../packages/bridge/src/native-messaging';
import {
  createPinnedLookup,
  downloadPublicUrl,
  isPublicIpAddress,
} from '../packages/bridge/src/network-security';
import { refuseReason } from '../packages/bridge/src/server';
import { restoreBrowserEvents } from '../packages/bridge/src/trace';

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
  it('checks uploads', async () => {
    await expect(checkFile({ path: 'relative.txt' })).rejects.toThrow('absolute path');
    await expect(checkFile({ path: folder })).rejects.toThrow('Not a file');
    await expect(checkFile({ path: path.join(folder, 'none') })).rejects.toThrow('File not found');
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
