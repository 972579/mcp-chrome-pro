import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listen, send } from '../packages/extension/src/background/debugger';
import { captureImage, pictureTaken } from '../packages/extension/src/background/screenshot';

vi.mock('../packages/extension/src/background/debugger', () => ({
  send: vi.fn(),
  listen: vi.fn(),
}));

const PARAMS = { format: 'png' };
/** Protocol methods that were sent, in order. */
const sent = () => vi.mocked(send).mock.calls.map(([, method]) => method.replace('Page.', ''));

/** Tells what listens to the tab about an event. */
let tell = (_method: string, _params: object, _session?: string) => {};
const stop = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  stop.mockReset();
  vi.mocked(listen).mockImplementation((_tab, handler) => {
    tell = handler;
    return stop;
  });
});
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

  it('takes one picture of a tab after the other, and says when all are taken', async () => {
    const answers: (() => void)[] = [];
    vi.mocked(send).mockImplementation(
      async (tab) => new Promise<any>((resolve) => answers.push(() => resolve({ data: `${tab}` }))),
    );
    const images = [captureImage(1, PARAMS), captureImage(1, PARAMS), captureImage(2, PARAMS)];
    let over = false;
    const all = pictureTaken(1).then(() => (over = true));
    await vi.advanceTimersByTimeAsync(10);
    // The other tab does not wait for this one.
    expect(vi.mocked(send).mock.calls.map(([tab]) => tab)).toEqual([1, 2]);
    answers[0]();
    await vi.advanceTimersByTimeAsync(10);
    expect(vi.mocked(send).mock.calls.map(([tab]) => tab)).toEqual([1, 2, 1]);
    expect(over).toBe(false);
    answers[1]();
    answers[2]();
    expect(await Promise.all(images)).toEqual(['1', '1', '2']);
    await all;
    await pictureTaken(1);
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

  it('gives up when the page is replaced, because Chrome never answers then', async () => {
    vi.mocked(send).mockImplementation(async (_tab, method) =>
      method === 'Page.captureScreenshot' ? new Promise<any>(() => {}) : undefined,
    );
    const image = captureImage(1, PARAMS);
    const refused = expect(image).rejects.toThrow('the page was being replaced');
    await vi.advanceTimersByTimeAsync(0);
    // Iframes come and go without any effect on the picture.
    tell('Page.frameNavigated', { frame: { parentId: 'main' } });
    tell('Page.frameNavigated', { frame: {} }, 'session of an iframe');
    await vi.advanceTimersByTimeAsync(1000);
    expect(stop).not.toHaveBeenCalled();
    tell('Page.frameNavigated', { frame: {} });
    await vi.advanceTimersByTimeAsync(200);
    await refused;
    expect(stop).toHaveBeenCalledOnce();
  });
});
