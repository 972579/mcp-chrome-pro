/** Compares how a page looks now with how it looked before. */
import type { PointedElement } from '@mcp-chrome-pro/engine';
import type { ImageContent } from '@mcp-chrome-pro/protocol';
import { keepAttached } from './debugger';
import { callEngine, runEngine, type OperationContext } from './engine-client';
import { ToolError } from './errors';
import { boxesOf, compareImages, type Box, type Pixels } from './pixels';
import { takeScreenshot, MAX_IMAGE_SIDE } from './screenshot';
import { waiting } from './steps';

/** Images that one session can keep; an earlier one makes room for a new one. */
const MAX_MARKS = 6;
/** Most regions in a result. */
const MAX_REGIONS = 10;
/** Longest time to wait for the pictures and fonts of a page. */
const LOAD_MS = 2000;
/** Space between the two pictures of a comparison. */
const GAP = 12;

/** A page as it looked at some time. */
interface Mark {
  tabId: number;
  name: string;
  selector?: string;
  fullPage?: boolean;
  bitmap: ImageBitmap;
}

/** Reason to keep the connection to a tab, see `keepAttached`. */
const reasonOf = (session: string) => `pictures of ${session}`;

/** Images by session, oldest first. */
const marks = new Map<string, Mark[]>();

export interface MarkOptions {
  /** Only this element. */
  selector?: string;
  fullPage?: boolean;
}

export interface DiffOptions {
  /** Selectors of parts that may differ, such as clocks and advertisements. */
  ignore?: string | string[];
  /** Largest difference of a colour that does not count, from 0 to 1. */
  threshold?: number;
  /** False leaves the picture out. */
  image?: boolean;
}

/** A picture of a page, and what the client should know about it. */
interface Capture {
  bitmap: ImageBitmap;
  note?: string;
}

/**
 * Take a picture of a page that stands still and has its pictures and fonts.
 * @param ctx Tab, timeout and abort signal.
 * @param options Which part.
 * @returns The picture, with a note when something had not loaded in time.
 */
async function capture(ctx: OperationContext, options: MarkOptions): Promise<Capture> {
  const loading = callEngine(ctx.tabId, 0, 'loaded', { waitMs: LOAD_MS });
  const reply = await waiting(ctx, 'pictures to load', loading);
  const missing = reply.s === 'ok' ? (reply.v as number) : 0;
  const note = missing
    ? `Note: ${missing} image${missing > 1 ? 's' : ''} had not loaded after ${LOAD_MS / 1000}s when the picture was taken.`
    : undefined;
  await callEngine(ctx.tabId, 0, 'still', { on: true });
  try {
    const { selector, fullPage } = options;
    const shot = await takeScreenshot(ctx, { selector, fullPage, type: 'png' }, true);
    const { data, mimeType } = shot.images[0];
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    return { bitmap: await createImageBitmap(new Blob([bytes], { type: mimeType })), note };
  } finally {
    await callEngine(ctx.tabId, 0, 'still', { on: false }).catch(() => undefined);
  }
}

/**
 * Keep how a page looks now, for `diffMark`.
 * @param ctx Tab, timeout and abort signal.
 * @param session MCP session, which the picture belongs to.
 * @param name Name to find it by; an earlier one with this name is replaced.
 * @param options Which part of the page.
 * @returns Size of the picture in CSS pixels, and a note when there is something to say.
 */
export async function markPage(
  ctx: OperationContext,
  session: string,
  name: string,
  options: MarkOptions = {},
): Promise<{ size: { width: number; height: number }; note?: string }> {
  const { bitmap, note } = await capture(ctx, options);
  const { selector, fullPage } = options;
  const kept = (marks.get(session) ?? []).filter((mark) => {
    const isSame = mark.name === name && mark.tabId === ctx.tabId;
    if (isSame) mark.bitmap.close();
    return !isSame;
  });
  while (kept.length >= MAX_MARKS) kept.shift()!.bitmap.close();
  marks.set(session, [...kept, { tabId: ctx.tabId, name, selector, fullPage, bitmap }]);
  keepAttached(ctx.tabId, reasonOf(session), true);
  return { size: { width: bitmap.width, height: bitmap.height }, note };
}

/** Get the pixels of a picture. */
function pixelsOf(bitmap: ImageBitmap): Pixels {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.drawImage(bitmap, 0, 0);
  return context.getImageData(0, 0, bitmap.width, bitmap.height);
}

/**
 * Draw both pictures next to each other, with frames around what differs.
 * @param before Earlier picture.
 * @param after Picture of now.
 * @param regions What differs.
 */
async function drawBoth(
  before: ImageBitmap,
  after: ImageBitmap,
  regions: Box[],
): Promise<ImageContent> {
  const width = before.width + GAP + after.width;
  const height = Math.max(before.height, after.height);
  const scale = Math.min(1, MAX_IMAGE_SIDE / width, MAX_IMAGE_SIDE / height);
  const canvas = new OffscreenCanvas(Math.round(width * scale), Math.round(height * scale));
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#777';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.scale(scale, scale);
  context.strokeStyle = '#e8112d';
  context.lineWidth = 2 / scale;
  for (const [bitmap, left] of [[before, 0] as const, [after, before.width + GAP] as const]) {
    context.drawImage(bitmap, left, 0);
    for (const box of regions)
      context.strokeRect(left + box.x - 2, box.y - 2, box.width + 4, box.height + 4);
  }
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { type: 'image', data: btoa(binary), mimeType: 'image/jpeg' };
}

/**
 * Compare a page with an earlier picture of it.
 * @param ctx Tab, timeout and abort signal.
 * @param session MCP session.
 * @param name Name given to `markPage`.
 * @param options What may differ.
 * @returns `result`: share of the pixels that differ in percent, and where, with the elements that
 *   are there now. `image`: before on the left and now on the right; left out when nothing differs.
 *   `note`: something the client should know about the picture of now.
 */
export async function diffMark(
  ctx: OperationContext,
  session: string,
  name: string,
  options: DiffOptions = {},
): Promise<{ result: object; image?: ImageContent; note?: string }> {
  const own = (marks.get(session) ?? []).filter((mark) => mark.tabId === ctx.tabId);
  const mark = own.find((entry) => entry.name === name);
  if (!mark) {
    const known = own.map((entry) => `"${entry.name}"`).join(', ');
    throw new ToolError(
      `There is no picture "${name}" of this tab${known ? `, only ${known}` : ''}. Call page.visual.mark("${name}") before the change.`,
    );
  }
  const { selector, fullPage } = mark;
  const { bitmap: after, note } = await capture(ctx, { selector, fullPage });
  try {
    // Pictures start at the corner of the element, of the page, or of the window.
    const origin = selector
      ? await boxOf(ctx, selector)
      : fullPage
        ? await scrollOffset(ctx)
        : { x: 0, y: 0 };
    const ignored: Box[] = [];
    for (const part of [options.ignore ?? []].flat())
      for (const box of await boxesOfAll(ctx, part))
        ignored.push({ ...box, x: box.x - origin.x, y: box.y - origin.y });
    const difference = compareImages(
      pixelsOf(mark.bitmap),
      pixelsOf(after),
      options.threshold ?? 0.1,
      ignored,
    );
    const regions = boxesOf(difference);
    const shown = regions.slice(0, MAX_REGIONS);
    const described = await Promise.all(
      shown.map(async (box) => {
        const point = { x: box.x + box.width / 2 + origin.x, y: box.y + box.height / 2 + origin.y };
        const asking = callEngine(ctx.tabId, 0, 'describe', point).catch(() => undefined);
        const reply = await asking;
        const element = reply?.s === 'ok' ? (reply.v as PointedElement | null) : null;
        return { ...box, ...(element ? { element: element.preview.slice(0, 160) } : {}) };
      }),
    );
    const size = (bitmap: ImageBitmap) => `${bitmap.width}×${bitmap.height}`;
    const resized = size(mark.bitmap) !== size(after);
    const result = {
      changedPercent: Math.round(difference.share * 10_000) / 100,
      ...(resized ? { size: `${size(mark.bitmap)} → ${size(after)}` } : {}),
      regions: described,
      ...(regions.length > shown.length ? { moreRegions: regions.length - shown.length } : {}),
    };
    if (options.image === false || (!regions.length && !resized)) return { result, note };
    return { result, note, image: await drawBoth(mark.bitmap, after, shown) };
  } finally {
    after.close();
  }
}

/** Where an element is in the window. */
async function boxOf(ctx: OperationContext, selector: string): Promise<Box> {
  const arg = { selector, kind: 'box' } as const;
  return (await runEngine<Box, 'read'>(ctx, 'read', arg, `compare "${selector}"`)).value;
}

/** Where all elements are that a selector matches; there may be none. */
async function boxesOfAll(ctx: OperationContext, selector: string): Promise<Box[]> {
  const arg = { selector, kind: 'allBoxes' } as const;
  return (await runEngine<Box[], 'read'>(ctx, 'read', arg, `ignore "${selector}"`)).value;
}

/** Where the page starts in the window; above it when the page is scrolled down. */
const scrollOffset = (ctx: OperationContext) => boxOf(ctx, 'html >> nth=0');

/**
 * Forget the pictures of a session, because it ended.
 * @param session MCP session id.
 */
export function forgetMarks(session: string): void {
  marks.get(session)?.forEach(({ bitmap, tabId }) => {
    bitmap.close();
    keepAttached(tabId, reasonOf(session), false);
  });
  marks.delete(session);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [session, list] of marks) {
    list.filter((mark) => mark.tabId === tabId).forEach(({ bitmap }) => bitmap.close());
    marks.set(
      session,
      list.filter((mark) => mark.tabId !== tabId),
    );
  }
});
