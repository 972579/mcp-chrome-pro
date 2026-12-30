import { createHash, createPublicKey } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { help } from '../packages/extension/src/sandbox/help';
import {
  EXTENSION_ID,
  EXTENSION_PUBLIC_KEY,
  isNewer,
  isRelease,
  RpcPeer,
  RUN_LIMITS,
  runTimeout,
  TOOLS,
  type WireMessage,
} from '../packages/protocol/src/index';

describe('extension identity', () => {
  it('ships a public key, never a private one', () => {
    const der = Buffer.from(EXTENSION_PUBLIC_KEY, 'base64');
    // A PKCS#8 private key parses as a private key only; this throws for one.
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    expect(key.type).toBe('public');
    expect(key.export({ format: 'der', type: 'spki' })).toEqual(der);
  });

  it('has an id that matches the key', () => {
    const hash = createHash('sha256')
      .update(Buffer.from(EXTENSION_PUBLIC_KEY, 'base64'))
      .digest('hex');
    const id = [...hash.slice(0, 32)]
      .map((digit) => String.fromCharCode(97 + parseInt(digit, 16)))
      .join('');
    expect(id).toBe(EXTENSION_ID);
  });
});

describe('tool definitions', () => {
  it('stay within their token budget', () => {
    // About 3.8 characters per token; clients may load this text into every request.
    expect(JSON.stringify(TOOLS).length / 3.8).toBeLessThan(2500);
  });

  it('do not claim to be read-only, because each can open addresses', () => {
    for (const { annotations } of TOOLS) expect(annotations?.readOnlyHint).not.toBe(true);
  });

  it('say that scripts do not run in the page, before anybody tries it', () => {
    const { description } = TOOLS.find(({ name }) => name === 'run')!;
    expect(description.slice(0, 600)).toMatch(
      /not run in the page.*`document`.*page\.evaluate\(fn\)/,
    );
  });

  it('end before clients give up, also when the bridge has to say that something hangs', () => {
    // Many clients wait for 60 seconds, whatever they are sent meanwhile.
    expect(RUN_LIMITS.callMs).toBeLessThanOrEqual(45_000);
    const { inputSchema } = TOOLS.find(({ name }) => name === 'run')!;
    expect(Object.keys(inputSchema.properties)).toEqual(
      expect.arrayContaining(['code', 'resume', 'stop']),
    );
    // A schema that requires code would keep strict clients from sending the others alone.
    expect(inputSchema.required).toBeUndefined();
  });

  it('are the four documented tools', () => {
    expect(TOOLS.map((tool) => tool.name)).toEqual(['run', 'snapshot', 'screenshot', 'tabs']);
  });
});

describe('versions', () => {
  it.each([
    ['0.1.10', '0.1.9', true],
    ['0.2.0', '0.1.9', true],
    ['1.0.0', '0.9.9', true],
    ['0.1.9', '0.1.10', false],
    ['0.9.9', '1.0.0', false],
    ['1.0.0', '1.0.0', false],
    ['2.0.0-beta.1', '1.0.0', false],
    ['2.0.0', 'unknown', false],
  ])('%s is newer than %s: %s', (version, than, expected) =>
    expect(isNewer(version, than)).toBe(expected),
  );
  it('are three numbers', () =>
    expect(['1.2.3', '1.2', '1.2.3-rc', ' 1.2.3', undefined].map(isRelease)).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]));
});

it('clamps script time limits', () => {
  expect([undefined, Number.NaN, '5', 10, 60_000, 1e9].map(runTimeout)).toEqual([
    30_000, 30_000, 30_000, 1000, 60_000, 300_000,
  ]);
});

describe('page.help', () => {
  it('explains everything the tool text and other topics name', () => {
    for (const name of ['page.route', 'route.fulfill', 'keyboard.down', 'waitForEvent', 'expect'])
      expect(help(name), name).not.toContain('No notes');
    expect(help('nonsense')).toContain('Topics: ');
  });
});

describe('RpcPeer', () => {
  /** Two peers connected to each other. */
  const pair = (handlers: Record<string, (params: never) => Promise<unknown>>) => {
    const left: RpcPeer<any> = new RpcPeer<any>(
      (m: WireMessage) => queueMicrotask(() => right.receive(m)),
      {},
    );
    const right: RpcPeer<any> = new RpcPeer<any>(
      (m: WireMessage) => queueMicrotask(() => left.receive(m)),
      handlers,
    );
    return left;
  };

  it('returns results and errors', async () => {
    const peer = pair({
      double: async (n: never) => (n as number) * 2,
      fail: async () => {
        throw new Error('nope');
      },
    });
    await expect(peer.request('double', 21, 1000)).resolves.toBe(42);
    await expect(peer.request('fail', null, 1000)).rejects.toThrow('nope');
    await expect(peer.request('missing', null, 1000)).rejects.toThrow('Unknown method missing');
  });

  it('times out and rejects everything when closed', async () => {
    const peer = pair({ hang: () => new Promise(() => undefined) });
    const onTimeout = vi.fn();
    await expect(peer.request('hang', null, 10, onTimeout)).rejects.toThrow('timed out');
    expect(onTimeout).toHaveBeenCalledOnce();
    const waiting = peer.request('hang', null, 10_000);
    peer.close('gone');
    await expect(waiting).rejects.toThrow('gone');
  });
});
