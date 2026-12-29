/** Labels on screenshots: every control the user can see, with the ref that scripts use for it. */
import type { FrameLabels, LabelBox } from '@mcp-chrome-pro/engine';
import type { ImageContent } from '@mcp-chrome-pro/protocol';
import { callEngine, framesOfRefs, type FramePlace } from './engine-client';

const MAX_LABELS = 150;
const MAX_FRAME_DEPTH = 3;
const FONT_PX = 12;

/** Label colours by kind of control, dark enough for white text. */
const COLORS: Record<string, string> = {
  link: '#1558b0',
  button: '#b3261e',
  textbox: '#137333',
  searchbox: '#137333',
  combobox: '#137333',
  spinbutton: '#137333',
};
const OTHER_COLOR = '#7b1fa2';

/** Part of the main viewport, in CSS pixels. */
interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What to label, and what could not be looked at. */
export interface Labels {
  boxes: LabelBox[];
  /** Iframes in view that have not loaded or do not answer. */
  unread: number;
}

/**
 * Collect the controls of a frame and of the iframes in it.
 * @param tabId Target tab.
 * @param frame Frame to look at and how it is reached.
 * @param area Where the frame's content is in the main viewport.
 * @param depth Nesting level, to stop runaway pages.
 * @returns Boxes in main-frame viewport coordinates; undefined when the frame does not answer.
 */
async function collect(
  tabId: number,
  frame: FramePlace,
  area: Area,
  depth: number,
): Promise<Labels | undefined> {
  const reply = await callEngine(tabId, frame.frameId, 'labels', {}).catch(() => undefined);
  if (reply?.s !== 'ok') return undefined;
  const { boxes, frames } = reply.v as FrameLabels;
  const visible = boxes
    .map((box) => ({ ...box, x: box.x + area.x, y: box.y + area.y }))
    .filter((box) => box.x < area.x + area.width && box.y < area.y + area.height);
  if (depth >= MAX_FRAME_DEPTH) return { boxes: visible, unread: 0 };
  const refs = frames.map(({ ref }) => ref);
  const children = await framesOfRefs(tabId, frame, refs).catch(() => undefined);
  const nested = await Promise.all(
    frames.map(async ({ ref, x, y, width, height }) => {
      const child = children?.get(ref);
      const place = { x: x + area.x, y: y + area.y, width, height };
      const inside = child && (await collect(tabId, child, place, depth + 1));
      return inside ?? { boxes: [], unread: 1 };
    }),
  );
  return {
    boxes: [...visible, ...nested.flatMap(({ boxes: inside }) => inside)],
    unread: nested.reduce((sum, { unread }) => sum + unread, 0),
  };
}

/**
 * Find the controls to label.
 * @param tabId Target tab.
 * @param viewport Size of the main viewport. Boxes are measured from its corner, however far the
 *   page is scrolled.
 * @returns At most 150 boxes in the order of the page, and how many iframes are left out.
 */
export async function findLabels(
  tabId: number,
  { width, height }: { width: number; height: number },
): Promise<Labels> {
  const main = { frameId: 0, path: [] };
  const found = await collect(tabId, main, { x: 0, y: 0, width, height }, 0);
  return { boxes: found?.boxes.slice(0, MAX_LABELS) ?? [], unread: found?.unread ?? 0 };
}

/**
 * Draw labels on a screenshot. The page itself is not touched, so the user sees nothing of it.
 * @param image Screenshot of the viewport.
 * @param boxes Controls in CSS pixels.
 * @param scale Image pixels per CSS pixel.
 * @returns The labelled image as JPEG.
 */
export async function drawLabels(
  image: ImageContent,
  boxes: LabelBox[],
  scale: number,
): Promise<ImageContent> {
  const bytes = Uint8Array.from(atob(image.data), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: image.mimeType }));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext('2d')!;
  context.drawImage(bitmap, 0, 0);
  context.font = `bold ${FONT_PX}px sans-serif`;
  context.textBaseline = 'top';
  const taken: Area[] = [];
  const height = FONT_PX + 3;
  for (const { ref, role, ...box } of boxes) {
    const x = box.x * scale;
    const y = box.y * scale;
    context.strokeStyle = context.fillStyle = COLORS[role] ?? OTHER_COLOR;
    context.lineWidth = 1;
    context.strokeRect(x + 0.5, y + 0.5, box.width * scale - 1, box.height * scale - 1);
    const width = context.measureText(ref).width + 6;
    // Above the control, below it, or inside: wherever no other label is.
    const places = [y - height, y + box.height * scale, y];
    const free = (top: number) =>
      top >= 0 &&
      top + height <= canvas.height &&
      !taken.some((t) => x < t.x + t.width && t.x < x + width && Math.abs(t.y - top) < height);
    const top = places.find(free) ?? Math.max(0, y);
    const left = Math.max(0, Math.min(x, canvas.width - width));
    taken.push({ x: left, y: top, width, height });
    context.fillRect(left, top, width, height);
    context.fillStyle = '#fff';
    context.fillText(ref, left + 3, top + 2);
  }
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
  const result = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < result.length; i += 0x8000)
    binary += String.fromCharCode(...result.subarray(i, i + 0x8000));
  return { type: 'image', data: btoa(binary), mimeType: 'image/jpeg' };
}

/**
 * List labelled controls as text, for those whose image says little, such as icons.
 * @param labels Labelled controls, and the number of iframes without labels.
 * @returns What the labels are for and one line for each, or that there are none. Iframes that are
 *   left out are named, because their controls look as if there was a reason to pass them over.
 */
export function describeLabels({ boxes, unread }: Labels): string {
  const lines = boxes.map(
    ({ ref, role, name }) => `${ref} ${role}${name ? ` ${JSON.stringify(name)}` : ''}`,
  );
  const head = `Labels are refs for locators, e.g. page.click('${boxes[0]?.ref}'):`;
  const text = boxes.length ? [head, ...lines] : ['No controls are visible.'];
  if (unread)
    text.push(
      `Note: ${unread === 1 ? '1 iframe has not loaded or does not answer, so its controls have' : `${unread} iframes have not loaded or do not answer, so their controls have`} no labels. If the page is still loading, take the screenshot again.`,
    );
  return text.join('\n');
}
