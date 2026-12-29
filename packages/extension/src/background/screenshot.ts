/** Screenshots through the debugger protocol; works for background tabs. */
import type { Point } from '@mcp-chrome-pro/engine';
import type { ImageContent } from '@mcp-chrome-pro/protocol';
import { read, STANDSTILL } from './actions';
import { answerOf, sleep, within } from './clock';
import { hold, listen, release, send, steady } from './debugger';
import { runEngine, toPagePoint, type OperationContext } from './engine-client';
import { messageOf, ToolError } from './errors';
import { describeLabels, drawLabels, findLabels } from './labels';
import { waiting } from './steps';

interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotOptions {
  selector?: string;
  fullPage?: boolean;
  /** Part of the viewport in CSS pixels. */
  clip?: Area;
  type?: 'jpeg' | 'png';
  /** Mark the controls in the viewport with their refs. */
  labels?: boolean;
  /**
   * Image pixels per CSS pixel, at most 4, to see details. Without it small elements are enlarged,
   * see `enlargementOf`, and everything else is as large as on the page.
   */
  scale?: number;
  /** Space around the element, in CSS pixels, to see what is next to it. */
  padding?: number;
}

export interface Screenshot {
  /** One image, or several that continue each other from top to bottom. */
  images: ImageContent[];
  /** What the reader must know to understand the images. */
  note?: string;
}

/** Longest side Chrome captures reliably. */
const MAX_SIDE = 16_000;
/**
 * Longest side of an image for a model. Larger images are made smaller before the model sees them,
 * which makes the text of a long page unreadable, or are refused.
 */
export const MAX_IMAGE_SIDE = 2500;
/** Most images one screenshot turns into. */
export const MAX_PARTS = 4;
/** After this time without an image, Chrome is made to draw. An image normally takes 50ms. */
const FRAME_LOST_MS = 250;
/** Longest time for a page to tell its size. One that takes longer hangs. */
const SIZE_LIMIT_MS = 10_000;
/** Longest time for one image. Those of very large pages take some seconds. */
const IMAGE_LIMIT_MS = 30_000;

/**
 * The last picture of each tab that is being taken or waits for those before it. Resolves when it
 * is over, never rejects.
 */
const underWay = new Map<number, Promise<void>>();
/** Longest time to wait for them. Only the picture of a page that hangs takes longer. */
const PICTURE_MS = 5000;

/**
 * Wait until no picture of a tab is being taken. Chrome gives the page another size for a picture
 * and afterwards the one that it had before. When the size is changed meanwhile, or taken back,
 * the page gets the old one again after that, and keeps it whatever is sent then.
 * @param tabId Target tab.
 * @returns Resolves after some seconds at the latest; never rejects.
 */
export async function pictureTaken(tabId: number): Promise<void> {
  const deadline = Date.now() + PICTURE_MS;
  for (let last; (last = underWay.get(tabId)) && Date.now() < deadline;)
    await within(last, deadline - Date.now(), undefined);
}

/**
 * Capture a tab when the pictures before this one are taken, because two that overlap leave the tab
 * with a wrong size. One that nobody waits for any more counts as well.
 * @param tabId Tab whose connection the caller holds.
 * @param params Parameters of `Page.captureScreenshot`.
 * @returns The image in base64; rejects when Chrome refuses.
 */
export function captureImage(tabId: number, params: object): Promise<string> {
  const earlier = underWay.get(tabId) ?? Promise.resolve();
  const image = within(earlier, PICTURE_MS, undefined).then(() => captureNow(tabId, params));
  const over = image.then(
    () => undefined,
    () => undefined,
  );
  underWay.set(tabId, over);
  void over.then(() => {
    if (underWay.get(tabId) === over) underWay.delete(tabId);
  });
  return image;
}

/**
 * Capture a tab, also one in the background. Chrome sends the image once a frame of the tab was
 * shown, but the frame of a background tab only counts as shown when the window draws, too. A
 * window without anything new to draw does not do that in headless Chrome on Linux, and the image
 * never comes. A screencast makes the window draw, and neither the page nor its size notices.
 * Asking for a second image would also help, but two must not overlap, see `captureImage`.
 * @param tabId Tab whose connection the caller holds.
 * @param params Parameters of `Page.captureScreenshot`.
 * @returns The image in base64; rejects when Chrome refuses.
 */
async function captureNow(tabId: number, params: object): Promise<string> {
  let onReplaced!: (error: Error) => void;
  const replaced = new Promise<never>((_, reject) => (onReplaced = reject));
  replaced.catch(() => undefined);
  const stopListening = listen(tabId, (method, event, session) => {
    if (method !== 'Page.frameNavigated' || session || event.frame.parentId) return;
    setTimeout(() => onReplaced(new PageReplacedError(REPLACED)), REPLACED_MS);
  });
  try {
    const image = send<{ data: string }>(tabId, 'Page.captureScreenshot', params);
    const quick = await Promise.race([image, replaced, sleep(FRAME_LOST_MS)]);
    if (quick) return quick.data;
    // Nobody looks at the frames of the screencast, so they are as small as possible.
    const tiny = { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16 };
    await send(tabId, 'Page.startScreencast', tiny).catch(() => undefined);
    try {
      return (await Promise.race([image, replaced])).data;
    } finally {
      await send(tabId, 'Page.stopScreencast').catch(() => undefined);
    }
  } finally {
    stopListening();
  }
}

/** The page went away while a picture of it was taken. Chrome never answers then. */
class PageReplacedError extends ToolError {}
const REPLACED =
  'Chrome could not take the picture, because the page was being replaced. Try again when it has loaded.';
/** Time for an image that was nearly ready when the page went away. */
const REPLACED_MS = 100;
/** How often a picture is started again because of that. A page can go through several addresses. */
const MAX_RESTARTS = 3;
/** Time for the new page to be there. */
const RESTART_MS = 150;

/** Pixels per CSS pixel that scripts pretend, by tab, see `pretendScale`. */
const pretended = new Map<number, number>();

/**
 * Remember that a tab pretends to be on another screen, because Chrome's answers do not say so.
 * @param tabId Target tab.
 * @param scale Pixels of the screen per CSS pixel; undefined for the user's own screen.
 */
export function pretendScale(tabId: number, scale?: number): void {
  if (scale) pretended.set(tabId, scale);
  else pretended.delete(tabId);
}

/** Longest side that a small element gets at most when it is enlarged. */
const ENLARGED_SIDE = 900;
const MAX_ENLARGEMENT = 3;

/**
 * How much to enlarge a small element. A line of one pixel or a button that is not quite in the
 * middle cannot be seen otherwise, and small images cost a model next to nothing.
 * @param width Width in CSS pixels.
 * @param height Height in CSS pixels.
 * @returns A whole number; 1 for elements that are large enough.
 */
export function enlargementOf(width: number, height: number): number {
  const fitting = Math.floor(ENLARGED_SIDE / Math.max(width, height, 1));
  return Math.min(Math.max(fitting, 1), MAX_ENLARGEMENT);
}

/**
 * Divide an area into images that a model can read. Wide areas are scaled down, high ones cut into
 * parts of equal height.
 * @param area Area to capture, in CSS pixels.
 * @param wantedScale Image pixels per CSS pixel, if there is room for that.
 * @returns The parts from top to bottom, image pixels per CSS pixel, and the height that is left
 *   out because the area is too high.
 */
export function divideArea(
  area: Area,
  wantedScale = 1,
): { parts: Area[]; scale: number; missing: number } {
  const scale = Math.min(wantedScale, MAX_IMAGE_SIDE / area.width);
  const highest = MAX_IMAGE_SIDE / scale;
  const wanted = Math.max(1, Math.ceil(area.height / highest));
  const count = Math.min(wanted, MAX_PARTS);
  const height = wanted > MAX_PARTS ? highest : area.height / count;
  const parts = Array.from({ length: count }, (_, i) => ({
    ...area,
    y: area.y + i * height,
    height,
  }));
  return { parts, scale, missing: Math.max(0, Math.round(area.height - count * height)) };
}

/**
 * Explain images that do not show the area one to one.
 * @param area Captured area.
 * @param division How it was divided.
 * @returns A line of text, or undefined when there is nothing to explain.
 */
function explain(area: Area, { parts, scale, missing }: ReturnType<typeof divideArea>) {
  const notes: string[] = [];
  if (parts.length > 1)
    notes.push(
      `${parts.length} images show the ${Math.round(area.height)}px from top to bottom, ${Math.round(parts[0].height)}px each.`,
    );
  if (missing)
    notes.push(
      `The last ${missing}px are missing; capture them with selector, or save everything with path.`,
    );
  if (scale < 1)
    notes.push(
      `Scaled to ${Math.round(scale * 100)}%: divide image positions by ${scale.toFixed(3)} for page.mouse.`,
    );
  if (scale > 1)
    notes.push(`Enlarged: ${Number(scale.toFixed(2))} image pixels are one CSS pixel.`);
  return notes.length ? `Note: ${notes.join(' ')}` : undefined;
}

/**
 * Find the area of an element in the viewport, after scrolling to it.
 * @param ctx Tab, timeout and abort signal.
 * @param selector Playwright selector or ref.
 */
async function elementArea(ctx: OperationContext, selector: string): Promise<Area> {
  const what = `screenshot "${selector}"`;
  const { target } = await runEngine(ctx, 'scroll', { selector }, what);
  const box = await read<Area>(ctx, selector, 'box');
  const origin = await toPagePoint(ctx.tabId, target, { x: box.x, y: box.y } as Point);
  if (!origin.done) throw new ToolError(`${what}: ${origin.why}`);
  if (box.width < 1 || box.height < 1) throw new ToolError(`${what}: the element has no size`);
  return { ...origin.value, width: box.width, height: box.height };
}

/** Largest number of image pixels per CSS pixel. */
const MAX_SCALE = 4;

/**
 * Make an area larger on all sides, but not larger than the page.
 * @param area Area in the page.
 * @param padding How much to add on each side.
 * @param page Size of the page.
 */
function widened(area: Area, padding: number, page: { width: number; height: number }): Area {
  const [x, y] = [Math.max(area.x - padding, 0), Math.max(area.y - padding, 0)];
  const right = Math.max(Math.min(area.x + area.width + padding, page.width), area.x + area.width);
  const bottom = Math.max(
    Math.min(area.y + area.height + padding, page.height),
    area.y + area.height,
  );
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * Take a picture as `shoot` does, and start again from the beginning when the page is replaced
 * meanwhile, because everything is somewhere else on the new one.
 * @param ctx Tab, timeout and abort signal.
 * @param options What to capture.
 * @param whole See `shoot`.
 * @returns The images, with a note when they need an explanation.
 */
export async function takeScreenshot(
  ctx: OperationContext,
  options: ScreenshotOptions = {},
  whole = false,
): Promise<Screenshot> {
  for (let restarts = 0; ; restarts += 1)
    try {
      return await shoot(ctx, options, whole);
    } catch (error) {
      const isLost =
        error instanceof PageReplacedError ||
        /unable to capture screenshot/i.test(messageOf(error));
      if (!isLost) throw error;
      if (restarts >= MAX_RESTARTS) throw new ToolError(REPLACED);
      await sleep(RESTART_MS, ctx.signal);
    }
}

/**
 * Capture a tab, its full page, one element or a region, at one pixel per CSS pixel unless another
 * scale is asked for or a small element is enlarged. Waits for the
 * debugging bar when an earlier action made it appear.
 * @param ctx Tab, timeout and abort signal.
 * @param options What to capture.
 * @param whole Return one image however large it is, for a file. Otherwise the images are made for
 *   a model, see `divideArea`.
 * @returns The images, with a note when they need an explanation.
 */
async function shoot(
  ctx: OperationContext,
  options: ScreenshotOptions,
  whole: boolean,
): Promise<Screenshot> {
  const { tabId } = ctx;
  if (options.labels && (options.fullPage || options.selector || options.clip))
    throw new ToolError('labels show the controls of the viewport; leave out the other options');
  await waiting(ctx, 'the debugger', hold(tabId, 'screenshot'));
  try {
    await waiting(ctx, STANDSTILL, steady(tabId));
    const clip = options.selector ? await elementArea(ctx, options.selector) : options.clip;
    const asking = send(tabId, 'Page.getLayoutMetrics');
    const metrics = await waiting(
      ctx,
      'the page to answer',
      answerOf(asking, SIZE_LIMIT_MS, ctx.signal),
    );
    const viewport = metrics.cssVisualViewport;
    // Areas are captured in pixels of the window, of which a zoomed page has more or fewer than its
    // own, and images have as many pixels as the screen.
    const zoom: number = viewport.zoom || 1;
    const density =
      pretended.get(tabId) ??
      (metrics.visualViewport.clientWidth / viewport.clientWidth / zoom || 1);
    const content = metrics.cssContentSize;
    const visible = {
      x: viewport.pageX,
      y: viewport.pageY,
      width: viewport.clientWidth,
      height: viewport.clientHeight,
    };
    let area: Area = visible;
    if (options.fullPage) area = { x: 0, y: 0, width: content.width, height: content.height };
    else if (clip) area = { ...clip, x: clip.x + viewport.pageX, y: clip.y + viewport.pageY };
    if (options.selector && options.padding) area = widened(area, options.padding, content);
    const format = options.type ?? 'jpeg';
    const capture = async (part: Area, scale: number): Promise<ImageContent> => {
      const capturing = captureImage(tabId, {
        format,
        ...(format === 'jpeg' ? { quality: 80 } : {}),
        clip: {
          x: part.x * zoom,
          y: part.y * zoom,
          width: part.width * zoom,
          height: part.height * zoom,
          scale: scale / zoom / density,
        },
        captureBeyondViewport: !!options.fullPage || !!clip,
        optimizeForSpeed: true,
      });
      const data = await waiting(ctx, 'the image', answerOf(capturing, IMAGE_LIMIT_MS, ctx.signal));
      return { type: 'image', data, mimeType: `image/${format}` };
    };
    // Playwright's own option of this name takes "css" and "device".
    const wanted =
      typeof options.scale === 'number' && options.scale > 0
        ? Math.min(options.scale, MAX_SCALE)
        : undefined;
    if (whole && !options.labels) {
      const { x, y } = area;
      const scale = wanted ?? 1;
      const most = MAX_SIDE / Math.max(scale, 1);
      const [width, height] = [area.width, area.height].map((side) => Math.min(side, most));
      return { images: [await capture({ x, y, width, height }, scale)] };
    }
    const enlarged = options.selector ? enlargementOf(area.width, area.height) : 1;
    const division = whole
      ? { parts: [area], scale: 1, missing: 0 }
      : divideArea(area, options.labels ? 1 : (wanted ?? enlarged));
    const note = explain(area, division);
    // Boxes and image must show the same moment, so nothing else happens in between.
    const labels = options.labels ? await findLabels(tabId, area) : undefined;
    const images: ImageContent[] = [];
    for (const part of division.parts) {
      ctx.signal?.throwIfAborted();
      images.push(await capture(part, division.scale));
    }
    if (!labels) return { images, note };
    const { parts, scale } = division;
    const drawn = images.map((image, i) => {
      const top = parts[i].y - area.y;
      const inPart = labels.boxes.filter(
        (box) => box.y < top + parts[i].height && box.y + box.height > top,
      );
      return drawLabels(
        image,
        inPart.map((box) => ({ ...box, y: box.y - top })),
        scale,
      );
    });
    return {
      images: await Promise.all(drawn),
      note: [note, describeLabels(labels)].filter(Boolean).join('\n'),
    };
  } finally {
    release(tabId, 'screenshot');
  }
}
