import { describe, expect, it, vi } from 'vitest';

/** The parts of Chrome that calls into frames need. Every frame has the engine and answers. */
const browser = vi.hoisted(() => {
  const closed: ((tabId: number) => void)[] = [];
  const event = { addListener: () => undefined };
  /** Numbers that the frames were called with, the latest last. */
  const numbers: number[] = [];
  /** Answer like the engine: iframes pass on the tokens they are given. */
  const executeScript = async ({ args }: { args: [string, any, number, number] }) => {
    const [op, arg, number] = args;
    numbers.push(number);
    const tokens = arg.requests?.map(({ token }: { token: string }) => token);
    const v = op === 'frameTokens' ? tokens : op === 'frameToken' ? arg.expected[0] : 1;
    return [{ result: { s: 'ok', v } }];
  };
  Object.assign(globalThis, {
    chrome: {
      tabs: { onRemoved: { addListener: (f: (tabId: number) => void) => closed.push(f) } },
      debugger: { onEvent: event, onDetach: event },
      scripting: { executeScript },
      webNavigation: { getAllFrames: async () => [{ frameId: 7, parentFrameId: 0, url: '' }] },
    },
  });
  return { numbers, close: (tabId: number) => closed.forEach((listener) => listener(tabId)) };
});

import {
  callEngine,
  framesOfRefs,
  runEngine,
} from '../packages/extension/src/background/engine-client';

const count = { selector: 'p', kind: 'count' } as const;

describe('what is known about the iframes of a tab', () => {
  /** Find the iframe of a tab, as a snapshot does. @returns Its number, which its refs begin with. */
  const show = async (tabId: number) => {
    await framesOfRefs(tabId, { frameId: 0, path: [] }, ['e1']);
    return browser.numbers.at(-1)!;
  };
  /** Use a ref of an iframe. @returns Where it leads to. */
  const follow = async (tabId: number, number: number) => {
    const arg = { ...count, selector: `f${number}e2` };
    return (await runEngine({ tabId, timeoutMs: 100 }, 'read', arg, 'read')).target;
  };
  const path = [{ frameId: 0, selector: 'aria-ref=e1' }];

  it('is forgotten when that tab is closed, and no other', async () => {
    const number = await show(5);
    const other = await show(50);
    expect(await follow(5, number)).toMatchObject({ frameId: 7, path });

    browser.close(5);
    await expect(follow(5, number)).rejects.toThrow(`Ref f${number}e2 is unknown`);
    expect(await follow(50, other)).toMatchObject({ frameId: 7, path });

    // Whatever has this id next starts from nothing, and old refs do not lead into it.
    await callEngine(5, 7, 'read', count);
    const next = browser.numbers.at(-1)!;
    expect(next).toBeGreaterThan(other);
    expect(await follow(5, next)).toMatchObject({ frameId: 7, path: [] });
  });
});
