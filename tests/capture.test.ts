import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { send } from '../packages/extension/src/background/debugger';
import { captureImage } from '../packages/extension/src/background/screenshot';

vi.mock('../packages/extension/src/background/debugger', () => ({ send: vi.fn() }));

const PARAMS = { format: 'png' };
/** Protocol methods that were sent, in order. */
const sent = () => vi.mocked(send).mock.calls.map(([, method]) => method.replace('Page.', ''));

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(send).mockReset();
});

describe('captureImage', () => {
  it('only asks for the image when Chrome answers', async () => {
    vi.mocked(send).mockResolvedValue({ data: 'image' });
    expect(await captureImage(1, PARAMS)).toBe('image');
    await vi.runAllTimersAsync();
    expect(vi.mocked(send).mock.calls).toEqual([[1, 'Page.captureScreenshot', PARAMS]]);
  });

  it('makes Chrome draw until the image comes, and never asks for a second one', async () => {
    let answer = (_: { data: string }) => {};
    vi.mocked(send).mockImplementation(async (_tab, method) =>
      method === 'Page.captureScreenshot'
        ? new Promise<any>((resolve) => (answer = resolve))
        : undefined,
    );
    const image = captureImage(1, PARAMS);
    await vi.advanceTimersByTimeAsync(240);
    expect(sent()).toEqual(['captureScreenshot']);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['captureScreenshot', 'startScreencast']);
    answer({ data: 'image' });
    expect(await image).toBe('image');
    expect(sent()).toEqual(['captureScreenshot', 'startScreencast', 'stopScreencast']);
  });

  it('passes on that Chrome refuses, also when the tab is closed meanwhile', async () => {
    vi.mocked(send).mockRejectedValue(new Error('No tab with id 1'));
    await expect(captureImage(1, PARAMS)).rejects.toThrow('No tab with id 1');
    expect(sent()).toEqual(['captureScreenshot']);

    vi.mocked(send).mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      throw new Error('Detached');
    });
    const refused = expect(captureImage(1, PARAMS)).rejects.toThrow('Detached');
    await vi.runAllTimersAsync();
    await refused;
  });
});
