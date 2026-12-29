/** Shows several styles next to each other, so that somebody can choose. */
import type { PreviewResult } from '@mcp-chrome-pro/engine';
import type { ImageContent } from '@mcp-chrome-pro/protocol';
import { callEngine, runEngine, type OperationContext } from './engine-client';
import { ToolError } from './errors';
import { bitmapOf, drawTogether, type Picture } from './pictures';
import { enlargementOf, takeScreenshot } from './screenshot';

/** Most variants in one picture. */
const MAX_VARIANTS = 8;
/** Space around the element in each picture. */
const DEFAULT_PADDING = 24;

export interface VariantOptions {
  /** Element to show; the window without it. */
  selector?: string;
  /** Selector of the iframe in which the styles are tried out. */
  frame?: string;
  /** Space around the element, in CSS pixels. */
  padding?: number;
}

/**
 * Try out styles one after the other, take a picture of each, and leave the page as it was. What the
 * session is trying out already stays, and is on all pictures.
 * @param ctx Tab, timeout and abort signal.
 * @param session MCP session.
 * @param variants CSS by name.
 * @param options What the pictures show.
 * @returns `result`: what each one changes. `image`: all of them with their names, and the page
 *   without them first.
 */
export async function compareVariants(
  ctx: OperationContext,
  session: string,
  variants: Record<string, string>,
  options: VariantOptions = {},
): Promise<{ result: object; image: ImageContent }> {
  const names = Object.keys(variants);
  if (!names.length || names.length > MAX_VARIANTS)
    throw new ToolError(`css.variants needs 1 to ${MAX_VARIANTS} variants, got ${names.length}`);
  const { frame, padding = DEFAULT_PADDING } = options;
  const inFrame = frame ? `${frame} >> internal:control=enter-frame >> ` : '';
  const selector = options.selector && `${inFrame}${options.selector} >> nth=0`;
  // An owner of its own, so that nothing of this gets into what the session exports.
  const owner = `${session} variants`;
  let scale: number | undefined;
  const picture = async (label: string): Promise<Picture> => {
    const shoot = async () => {
      const shot = selector
        ? { selector, padding, scale, type: 'png' as const }
        : { type: 'png' as const };
      return bitmapOf((await takeScreenshot(ctx, shot, true)).images[0]);
    };
    const bitmap = await shoot();
    if (scale !== undefined || !selector) return { bitmap, label };
    scale = enlargementOf(bitmap.width, bitmap.height);
    if (scale === 1) return { bitmap, label };
    bitmap.close();
    return { bitmap: await shoot(), label };
  };
  const pictures: Picture[] = [];
  const result: Record<string, object> = {};
  let frameId = 0;
  try {
    pictures.push(await picture('now'));
    for (const name of names) {
      ctx.signal?.throwIfAborted();
      const arg = {
        selector: `${inFrame}html >> nth=0`,
        ...{ owner, id: name, css: variants[name], token: crypto.randomUUID() },
      };
      const { value, target } = await runEngine<PreviewResult, 'preview'>(
        ctx,
        'preview',
        arg,
        `css.variants "${name}"`,
      );
      frameId = target.frameId;
      const { changed, sizes, inactive, invalid, same } = value;
      const others = same.map(({ selector: rule, property }) => `${rule} ${property}`);
      result[name] = {
        changed,
        ...(sizes.length ? { sizes } : {}),
        ...(inactive.length || others.length ? { withoutEffect: [...inactive, ...others] } : {}),
        ...(invalid.length ? { invalid } : {}),
      };
      await callEngine(ctx.tabId, frameId, 'unmark', { tokens: [arg.token] });
      pictures.push(await picture(name));
      await callEngine(ctx.tabId, frameId, 'previewReset', { owner });
    }
    return { result, image: await drawTogether(pictures) };
  } finally {
    await callEngine(ctx.tabId, frameId, 'previewReset', { owner }).catch(() => undefined);
    pictures.forEach(({ bitmap }) => bitmap.close());
  }
}
