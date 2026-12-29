import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pageMethods } from '../packages/extension/src/background/page-api';
import { nameCall, Steps, Timings, waiting } from '../packages/extension/src/background/steps';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());
const never = new Promise<never>(() => undefined);

describe('nameCall', () => {
  it('uses the names that scripts know, with the selector', () => {
    expect(nameCall('click', ['#go'])).toBe('click "#go"');
    expect(nameCall('type', ['#name', 'text'])).toBe('pressSequentially "#name"');
    expect(nameCall('read', ['h1', 'count'])).toBe('count "h1"');
    expect(nameCall('expect', [{ selector: '#ok', expression: 'to.be.visible' }])).toBe(
      'expect "#ok"',
    );
    expect(nameCall('response.wait', ['token', 0])).toBe('waitForResponse');
    expect(nameCall('sleep', [500, true])).toBe('waitForTimeout');
    expect(nameCall('sleep', [20])).toBe('a repeated check');
  });

  it('never shows what a script enters, sends or opens', () => {
    const secret = 's3cret';
    const special: Record<string, unknown[]> = {
      // The first argument is a selector or a description, which may be shown.
      type: [null, secret],
      read: ['#a', 'attribute', secret],
      expect: [{ selector: '#a', expectedText: [{ string: secret }] }, secret],
    };
    const selectorFirst = Object.keys(pageMethods).filter((name) =>
      nameCall(name, ['#a', 'x']).includes('"#a"'),
    );
    for (const name of Object.keys(pageMethods)) {
      const args = special[name] ?? [selectorFirst.includes(name) ? '#a' : secret, secret, secret];
      expect(nameCall(name, args), name).not.toContain(secret);
    }
    // Everything on this list was looked at: a method that starts with a text must not be added.
    expect(selectorFirst.sort()).toEqual(
      [
        ...['click', 'dispatchEvent', 'drag', 'evaluateInFrame', 'evaluateOn', 'fill', 'focus'],
        ...[
          'hover',
          'inspect',
          'press',
          'read',
          'scroll',
          'selectOption',
          'selectText',
          'setChecked',
        ],
        ...['setInputFiles', 'type', 'waitFor'],
      ].sort(),
    );
  });

  it('keeps long selectors short and on one line', () => {
    expect(nameCall('click', ['a\n  b'])).toBe('click "a b"');
    expect(nameCall('click', ['x'.repeat(500)])).toBe(`click "${'x'.repeat(120)}…"`);
  });
});

describe('Steps', () => {
  it('names only the call that has been going on for the longest time', () => {
    const steps = new Steps();
    expect(steps.describe()).toBeUndefined();
    const first = steps.begin('click', ['#a']);
    vi.advanceTimersByTime(1000);
    steps.begin('fill', ['#b', 'text']);
    vi.advanceTimersByTime(500);
    expect(steps.describe()).toBe('click "#a", which had run for 1.5s');
    steps.end(first);
    expect(steps.describe()).toBe('fill "#b", which had run for 0.5s');
    steps.clear();
    expect(steps.describe()).toBeUndefined();
  });

  it('tells what a failed script has done, in the order it was done', () => {
    const steps = new Steps();
    const run = (method: string, args: unknown[], succeeded = true) =>
      steps.end(steps.begin(method, args), succeeded);
    run('read', ['h1', 'textContent']);
    run('waitFor', ['#a']);
    expect(steps.describeFinished()).toBeUndefined();
    run('fill', ['#user', 's3cret']);
    run('click', ['#gone'], false);
    run('goto', ['https://a.example/?token=s3cret']);
    expect(steps.describeFinished()).toBe(
      'Done before the error, so do not simply repeat it: fill "#user", goto',
    );
    for (let i = 0; i < 9; i += 1) run('click', [`#b${i}`]);
    expect(steps.describeFinished()).toMatch(/: 11 steps, the last ones: click "#b3", .*"#b8"$/);
  });

  it('tells what the call waits for now, not what it waited for before', async () => {
    const steps = new Steps();
    const step = steps.begin('click', ['#a']);
    await step.wait('the page to answer', Promise.resolve());
    await expect(
      step.wait('the iframe to answer', Promise.reject(new Error('no'))),
    ).rejects.toThrow('no');
    expect(steps.describe()).toBe('click "#a", which had run for 0.0s');
    vi.advanceTimersByTime(200);
    void step.wait('the page to stand still', never);
    vi.advanceTimersByTime(2000);
    expect(steps.describe()).toBe(
      'click "#a", which had run for 2.2s and was waiting for the page to stand still (2.0s)',
    );
  });

  it('keeps the waits of calls and of scripts apart', () => {
    const [one, two] = [new Steps(), new Steps()];
    one.begin('hover', ['#a']);
    const later = one.begin('click', ['#b']);
    void waiting({ step: later }, 'the page to answer', never);
    expect(one.describe()).toBe('hover "#a", which had run for 0.0s');
    expect(two.describe()).toBeUndefined();
  });

  it('adds up what the calls of a tool wait for, counting overlaps once', async () => {
    const timings = new Timings();
    const steps = new Steps(timings);
    const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const [one, two] = [steps.begin('click', ['#a']), steps.begin('click', ['#b'])];
    const both = Promise.all([
      one.wait('the page to answer', after(100)),
      two.wait('the page to answer', after(300)),
      two.wait('the page to stand still', after(200)),
      timings.measure('nothing worth telling', after(0)),
    ]);
    await vi.advanceTimersByTimeAsync(300);
    await both;
    await vi.advanceTimersByTimeAsync(50);
    expect(timings.describe()).toBe(
      'Timing: 350 ms; waited for the page to answer 300, the page to stand still 200',
    );
    expect(new Timings().describe()).toBe('Timing: 0 ms');
  });

  it('leaves operations without a script alone', async () => {
    const work = Promise.resolve(1);
    expect(waiting({}, 'anything', work)).toBe(work);
  });
});
