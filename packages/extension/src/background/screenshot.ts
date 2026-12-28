/** Screenshots through the debugger protocol; works for background tabs. */
import type { Point } from '@mcp-chrome-pro/engine';
import type { ImageContent } from '@mcp-chrome-pro/protocol';
import { read } from './actions';
import { hold, release, send, steady } from './debugger';
import { runEngine, toPagePoint, type OperationContext } from './engine-client';
import { ToolError } from './errors';

export interface ScreenshotOptions {
  selector?: string;
  fullPage?: boolean;
  /** Part of the viewport in CSS pixels. */
  clip?: { x: number; y: number; width: number; height: number };
  type?: 'jpeg' | 'png';
}

/** Longest side Chrome captures reliably. */
const MAX_SIDE = 16_000;

/**
 * Capture a tab, its full page, one element or a region, at one pixel per CSS pixel. Waits for the
 * debugging bar when an earlier action made it appear.
 * @param ctx Tab, timeout and abort signal.
 * @param options What to capture.
 * @returns MCP image content.
 */
export async function takeScreenshot(
  ctx: OperationContext,
  options: ScreenshotOptions = {},
): Promise<ImageContent> {
  const { tabId } = ctx;
  await hold(tabId, 'screenshot');
  try {
    await steady(tabId);
    let clip = options.clip;
    if (options.selector) {
      const what = `screenshot "${options.selector}"`;
      const { target } = await runEngine(ctx, 'scroll', { selector: options.selector }, what);
      const box = await read<NonNullable<typeof clip>>(ctx, options.selector, 'box');
      const origin = await toPagePoint(tabId, target, { x: box.x, y: box.y } as Point);
      if (!origin.done) throw new ToolError(`${what}: ${origin.why}`);
      if (box.width < 1 || box.height < 1) throw new ToolError(`${what}: the element has no size`);
      clip = { ...origin.value, width: box.width, height: box.height };
    }
    const metrics = await send(tabId, 'Page.getLayoutMetrics');
    const viewport = metrics.cssVisualViewport;
    const pixelRatio = metrics.visualViewport.clientWidth / viewport.clientWidth || 1;
    const content = metrics.cssContentSize;
    const area = options.fullPage
      ? {
          x: 0,
          y: 0,
          width: Math.min(content.width, MAX_SIDE),
          height: Math.min(content.height, MAX_SIDE),
        }
      : clip
        ? { ...clip, x: clip.x + viewport.pageX, y: clip.y + viewport.pageY }
        : {
            x: viewport.pageX,
            y: viewport.pageY,
            width: viewport.clientWidth,
            height: viewport.clientHeight,
          };
    const format = options.type ?? 'jpeg';
    const { data } = await send(tabId, 'Page.captureScreenshot', {
      format,
      ...(format === 'jpeg' ? { quality: 80 } : {}),
      clip: { ...area, scale: 1 / pixelRatio },
      captureBeyondViewport: !!options.fullPage || !!clip,
      optimizeForSpeed: true,
    });
    return { type: 'image', data, mimeType: `image/${format}` };
  } finally {
    release(tabId, 'screenshot');
  }
}
