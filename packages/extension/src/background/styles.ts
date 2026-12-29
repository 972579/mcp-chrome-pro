/** Explains why elements look the way they do, and lets scripts try out other styles. */
import type { LayoutInfo, PreviewResult } from '@mcp-chrome-pro/engine';
import { markAttribute } from '@mcp-chrome-pro/engine/marks';
import { decide, type Decision, type Declaration, type MatchedStyles } from './cascade';
import { listen, send } from './debugger';
import { callEngine, runEngine, type OperationContext } from './engine-client';
import { messageOf } from './errors';
import { withMarked, withNodes } from './frame-scripts';
import { waiting } from './steps';

/** Most lines about styles in one result. */
const MAX_LINES = 60;

/** A stylesheet as the protocol announces it. */
interface SheetHeader {
  styleSheetId: string;
  sourceURL: string;
  startLine: number;
  isInline: boolean;
  isConstructed?: boolean;
  ownerNode?: number;
}

/** What is known about one element's styles. */
interface Explanation {
  /** One line for each property, or for properties that one declaration sets together. */
  lines: string[];
  /** File of the component that rendered the element, in development builds of some frameworks. */
  file?: string;
}

/**
 * Runs in the page's own world: find the source file of the component that rendered an element. Only
 * development builds of Vue and of React up to version 18 keep it.
 */
function componentFile(this: any): string | undefined {
  const climb = (start: any, up: string, read: (node: any) => string | undefined) => {
    for (let node = start, i = 0; node && i < 100; node = node[up], i += 1) {
      const file = read(node);
      if (file) return file;
    }
    return undefined;
  };
  for (let element = this; element; element = element.parentElement) {
    const vue3 = element.__vueParentComponent;
    if (vue3) return climb(vue3, 'parent', (c) => c.type?.__file);
    const vue2 = element.__vue__;
    if (vue2) return climb(vue2, '$parent', (c) => c.$options?.__file);
    const key = Object.keys(element).find((name) => name.startsWith('__reactFiber$'));
    if (key)
      return climb(element[key], 'return', (fiber) => {
        const source = fiber._debugSource;
        return source && `${source.fileName}:${source.lineNumber}`;
      });
  }
  return undefined;
}

/**
 * Say where a declaration is written.
 * @param declaration The declaration.
 * @param header Its stylesheet.
 * @param file Source file that a development server names for the stylesheet.
 * @param origin Origin of the page; addresses of the page's own site are shown without it.
 */
export function placeOf(
  { line = 0 }: Pick<Declaration, 'line'>,
  header: SheetHeader | undefined,
  file: string | undefined,
  origin: string,
): string {
  // Lines of compiled styles say nothing about their source.
  if (file) return /\.css$/.test(file) ? `${file}:${line + 1}` : file;
  if (!header) return '';
  if (!header.sourceURL) return 'added by a script';
  const url = header.sourceURL.replace(/[?#].*$/, '');
  const address = url.startsWith(`${origin}/`) ? url.slice(origin.length) : url;
  // Lines of a <style> element are counted from its own start.
  if (header.isInline) return `<style> in ${address}:${header.startLine + line + 1}`;
  return `${address}:${line + 1}`;
}

/** Values that mean the same however they are computed. */
const PLAIN_VALUE =
  /^(?:-?[\d.]+px|none|block|flex|grid|absolute|relative|fixed|sticky|hidden|nowrap|bold)$/;
const SIZE = /^(?:min-|max-)?(?:width|height|inline-size|block-size)$/;

/**
 * Note that an element does not have the value that was declared for it.
 * @param property Longhand.
 * @param declared Value as written.
 * @param computed Value it has.
 */
function mismatch(property: string, declared: string, computed: string): string {
  const plain = declared.replace(/\s*!important$/i, '');
  if (!PLAIN_VALUE.test(plain) || plain === computed || (plain === 'bold' && computed === '700'))
    return '';
  return SIZE.test(property)
    ? '; the layout gives it another size'
    : '; not certain, an animation, a transition or a zoom may decide';
}

/**
 * Put decisions into words. Longhands that one declaration sets together share a line.
 * @param decisions Decisions by longhand.
 * @param computed Computed values.
 * @param place Says where a declaration is written.
 */
export function describeDecisions(
  decisions: Map<string, Decision>,
  computed: Map<string, string>,
  place: (declaration: Declaration) => string,
): string[] {
  const rule = (declaration: Declaration) => {
    const { selector, name, value, conditions, layer } = declaration;
    const around = [...conditions, ...(layer ? [`@layer ${layer}`] : [])];
    const where = place(declaration);
    return `${selector} { ${name}: ${value} }${where ? ` (${where})` : ''}${around.length ? ` in ${around.join(' ')}` : ''}`;
  };
  const groups = new Map<string, { names: string[]; decision: Decision }>();
  for (const [name, decision] of decisions) {
    const { winner, losers } = decision;
    const key = JSON.stringify([winner ?? name, losers, decision.inheritedFrom]);
    const group = groups.get(key);
    if (group) group.names.push(name);
    else groups.set(key, { names: [name], decision });
  }
  return [...groups.values()].map(({ names, decision }) => {
    const { winner, losers, inheritedFrom } = decision;
    const values = [...new Set(names.map((name) => computed.get(name) ?? ''))];
    const label = names.length > 1 && winner && names.length === winner.covers ? winner.name : '';
    // Shorthands such as `border` also set things that nobody asked about.
    const head =
      label && values.length > 4 ? label : `${label || names.join(', ')}: ${values.join(' ')}`;
    if (!winner) return `${head} ← nothing on the page sets it`;
    const from =
      inheritedFrom === undefined
        ? ''
        : `inherited from ${inheritedFrom === 1 ? 'the parent' : `${inheritedFrom} levels up`}, `;
    const by = winner.origin === 'user-agent' ? "the browser's default" : rule(winner);
    const differs = names.length === 1 ? mismatch(names[0], winner.value, values[0]) : '';
    const over = losers.length ? `; overrides ${losers.map(rule).join(', ')}` : '';
    return `${head} ← ${from}${by}${differs}${over}`;
  });
}

/**
 * Explain the styles of a marked element.
 * @param ctx Tab, timeout and abort signal.
 * @param token Token of the mark on the element, which is removed.
 * @param props Properties to explain; without them, all that the page sets on the element.
 * @param tried Selectors of the styles that are being tried out. Only properties that another rule
 *   decides are explained then.
 * @returns The explanation; rejects when the element is gone.
 */
async function explain(
  ctx: OperationContext,
  token: string,
  props?: string[],
  tried?: Set<string>,
): Promise<Explanation> {
  const { tabId, signal } = ctx;
  const work = withMarked(
    tabId,
    token,
    async ({ objectId, sessionId }) => {
      const ask = <T = any>(method: string, params: object = {}) =>
        send<T>(tabId, method, params, sessionId);
      const inPage = async (fn: Function | string) => {
        const functionDeclaration = String(fn);
        const params = { objectId, functionDeclaration, returnByValue: true };
        return (await ask('Runtime.callFunctionOn', params)).result?.value;
      };
      const sheets = new Map<string, SheetHeader>();
      const stopListening = listen(tabId, (method, params, session) => {
        if (method === 'CSS.styleSheetAdded' && session === sessionId)
          sheets.set(params.header.styleSheetId, params.header);
      });
      const explaining = async () => {
        await ask('CSS.enable');
        const { nodeId } = await ask('DOM.requestNode', { objectId });
        const [matched, values, file, origin] = await Promise.all([
          ask<MatchedStyles>('CSS.getMatchedStylesForNode', { nodeId }),
          ask('CSS.getComputedStyleForNode', { nodeId }),
          inPage(componentFile).catch(() => undefined),
          inPage('function () { return this.ownerDocument.defaultView.location.origin; }'),
        ]);
        const computed = new Map<string, string>(
          values.computedStyle.map(({ name, value }: any) => [name, value]),
        );
        const decisions = decide(matched, props && longhandsOf(props, computed));
        if (tried) {
          const isTried = ({ sheet, selector }: Declaration) =>
            !!sheet && !!sheets.get(sheet)?.isConstructed && tried.has(selector);
          for (const [name, { winner, losers }] of decisions) {
            if (!winner || isTried(winner)) decisions.delete(name);
            losers.splice(0, losers.length, ...losers.filter((loser) => !isTried(loser)));
          }
        }
        const used = [...decisions.values()].flatMap(({ winner, losers }) => [
          ...(winner ? [winner] : []),
          ...losers,
        ]);
        const files = new Map<string, string>();
        for (const id of new Set(used.map(({ sheet }) => sheet))) {
          const owner = id && sheets.get(id)?.ownerNode;
          if (!owner) continue;
          const described = await ask('DOM.describeNode', { backendNodeId: owner }).catch(
            () => undefined,
          );
          const attributes: string[] = described?.node.attributes ?? [];
          const at = attributes.indexOf('data-vite-dev-id');
          if (at >= 0) files.set(id, attributes[at + 1].replace(/\?.*$/, ''));
        }
        const place = (declaration: Declaration) => {
          const { sheet } = declaration;
          return sheet
            ? placeOf(declaration, sheets.get(sheet), files.get(sheet), String(origin))
            : '';
        };
        const lines = describeDecisions(decisions, computed, place);
        const more = lines.length - MAX_LINES;
        if (more > 0) lines.splice(MAX_LINES, more, `… ${more} more; pass props to choose`);
        return { lines, file };
      };
      try {
        await inPage(`function () { this.removeAttribute('${markAttribute(token)}'); }`);
        return await withNodes(tabId, sessionId, () =>
          explaining().finally(() => ask('CSS.disable').catch(() => undefined)),
        );
      } finally {
        stopListening();
      }
    },
    signal,
  );
  return waiting(ctx, 'Chrome to explain the styles', work);
}

/**
 * Remove marks from elements that could not be explained. Never rejects: the page may be gone.
 * @param tabId Target tab.
 * @param frameId Frame with the elements.
 * @param tokens Tokens of the marks.
 */
async function unmark(tabId: number, frameId: number, tokens: string[]): Promise<void> {
  await callEngine(tabId, frameId, 'unmark', { tokens }).catch(() => undefined);
}

/** Shorthands for the four sides, among whose names are others such as `margin-trim`. */
const SIDES = /^(?:margin|padding|inset|scroll-margin|scroll-padding)$/;

/** Writes `marginTop` as `margin-top`; custom properties stay. */
const kebab = (name: string) =>
  name.startsWith('--') ? name : name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/**
 * Replace shorthands by what they stand for.
 * @param props Names as a script gives them, such as `margin` or `marginTop`.
 * @param computed Computed values, which have longhands only.
 */
export function longhandsOf(props: string[], computed: ReadonlyMap<string, string>): string[] {
  return [
    ...new Set(
      props.map(kebab).flatMap((name) => {
        if (computed.has(name)) return [name];
        if (SIDES.test(name))
          return ['top', 'right', 'bottom', 'left'].map((side) =>
            name === 'inset' ? side : `${name}-${side}`,
          );
        const [first, last] = name.split('-');
        const parts = [...computed.keys()]
          .filter((key) => !/-(?:block|inline)-/.test(key))
          .filter(
            // `border-color` stands for `border-top-color` and its siblings.
            (key) =>
              key.startsWith(`${name}-`) ||
              (last && key.startsWith(`${first}-`) && key.endsWith(`-${last}`)),
          );
        return parts.length ? parts : [name];
      }),
    ),
  ];
}

/**
 * Explain size, layout and styles of an element.
 * @param ctx Tab, timeout and abort signal.
 * @param selector Playwright selector or ref.
 * @param options `props`: the properties of interest; without them, all that the page sets.
 * @returns What the element is, its box, its place in the layout, and for each property which rule
 *   decides, where that is written, and what it overrides.
 */
export async function inspect(
  ctx: OperationContext,
  selector: string,
  options: { props?: string[] | string; strict?: boolean } = {},
): Promise<LayoutInfo & { file?: string; styles: string[] }> {
  const { strict } = options;
  const what = `inspect "${selector}"`;
  const token = crypto.randomUUID();
  // Looked up once: the selector may lead to another element a moment later.
  const { value, target } = await runEngine<LayoutInfo, 'layout'>(
    ctx,
    'layout',
    { selector, token, strict },
    what,
  );
  const props = options.props === undefined ? undefined : [options.props].flat();
  const { lines, file } = await explain(ctx, token, props).catch((error) =>
    unmark(ctx.tabId, target.frameId, [token]).then(() => Promise.reject(error)),
  );
  return { ...value, ...(file ? { file } : {}), styles: lines };
}

/** A document in which a session is trying out styles. */
interface Place {
  tabId: number;
  frameId: number;
  /** Selector of the iframe, as the script gave it; undefined for the page itself. */
  frame?: string;
}

/** Documents in which each session is trying out styles, by tab and frame. */
const previewed = new Map<string, Map<string, Place>>();

/**
 * The documents of a tab in which a session is trying out styles, the page itself first.
 * @param session MCP session.
 * @param tabId Tab.
 */
const placesOf = (session: string, tabId: number): Place[] =>
  [...(previewed.get(session)?.values() ?? [])]
    .filter((place) => place.tabId === tabId)
    .sort((a, b) => a.frameId - b.frameId);

/** Selector of a document: that of the tab, or of an iframe. */
const documentOf = (frame?: string) =>
  frame ? `${frame} >> internal:control=enter-frame >> html >> nth=0` : 'html >> nth=0';

/**
 * Try out styles in a page without changing its own.
 * @param ctx Tab, timeout and abort signal.
 * @param session MCP session, whose previews end with it.
 * @param css Style rules.
 * @param frame Selector of the iframe to change; the page itself without it.
 * @returns Id for `resetPreview`, what changed, and for every declaration without effect the rule
 *   that is stronger. Rejects when the CSS is not valid or matches nothing.
 */
export async function previewStyles(
  ctx: OperationContext,
  session: string,
  css: string,
  frame?: string,
): Promise<object> {
  const arg = { selector: documentOf(frame), owner: session, css };
  const { value, target } = await runEngine<PreviewResult, 'preview'>(
    ctx,
    'preview',
    arg,
    'css.preview',
  );
  const place = { tabId: ctx.tabId, frameId: target.frameId, frame };
  const places = previewed.get(session) ?? new Map();
  previewed.set(session, places);
  places.set(`${ctx.tabId}:${target.frameId}`, place);
  const byElement = new Map<string, PreviewResult['same']>();
  for (const entry of value.same)
    byElement.set(String(entry.mark), [...(byElement.get(String(entry.mark)) ?? []), entry]);
  const stronger: string[] = [];
  try {
    for (const [mark, entries] of byElement) {
      const props = entries.map(({ property }) => property);
      const tried = new Set(entries.map(({ selector }) => selector));
      stronger.push(...(await explain(ctx, mark, props, tried)).lines);
    }
  } catch (error) {
    await unmark(ctx.tabId, target.frameId, [...byElement.keys()]);
    ctx.signal?.throwIfAborted();
    // The styles are in the page already, so this must not look as if nothing had happened.
    const names = [...new Set(value.same.map(({ property }) => property))].join(', ');
    stronger.push(`${names}: did not change, which could not be explained: ${messageOf(error)}`);
  }
  const { id, matched, changed, invalid } = value;
  const more = changed.length - MAX_LINES;
  if (more > 0) changed.splice(MAX_LINES, more, `… ${more} more`);
  return {
    id,
    matched,
    changed,
    ...(stronger.length ? { withoutEffect: stronger } : {}),
    ...(invalid.length ? { invalid } : {}),
  };
}

/**
 * End previews.
 * @param ctx Tab, timeout and abort signal.
 * @param session MCP session; the previews of others stay.
 * @param id One preview; without it, all of the session in this tab.
 * @param frame Selector of an iframe, to end only those in it.
 * @returns Ids of the previews that ended; none when the page was loaded again meanwhile.
 */
export async function resetPreview(
  ctx: OperationContext,
  session: string,
  id?: string,
  frame?: string,
): Promise<string[]> {
  if (frame) {
    const arg = { selector: documentOf(frame), owner: session, id };
    return (await runEngine<string[], 'previewReset'>(ctx, 'previewReset', arg, 'css.reset')).value;
  }
  const ended: string[] = [];
  for (const { tabId, frameId } of placesOf(session, ctx.tabId)) {
    const arg = { selector: 'html', owner: session, id };
    const reply = await waiting(ctx, 'the page', callEngine(tabId, frameId, 'previewReset', arg));
    if (reply.s === 'ok') ended.push(...(reply.v as string[]));
  }
  return ended;
}

/**
 * Get the CSS of a session's previews, to be put into the source.
 * @param ctx Tab, timeout and abort signal.
 * @param session MCP session.
 * @param frame Selector of an iframe, for only those in it.
 * @returns The CSS; that of iframes comes last, below a comment that names the iframe.
 */
export async function exportPreviews(
  ctx: OperationContext,
  session: string,
  frame?: string,
): Promise<string> {
  const join = (list: { css: string }[]) => list.map(({ css }) => css).join('\n');
  if (frame) {
    const arg = { selector: documentOf(frame), owner: session };
    const what = 'css.export';
    return join(
      (await runEngine<{ css: string }[], 'previewList'>(ctx, 'previewList', arg, what)).value,
    );
  }
  const parts: string[] = [];
  for (const place of placesOf(session, ctx.tabId)) {
    const arg = { selector: 'html', owner: session };
    const asking = callEngine(place.tabId, place.frameId, 'previewList', arg);
    const reply = await waiting(ctx, 'the page', asking);
    const css = reply.s === 'ok' ? join(reply.v as { css: string }[]) : '';
    if (css) parts.push(place.frame ? `/* in the iframe ${place.frame} */\n${css}` : css);
  }
  return parts.join('\n');
}

/**
 * Take back everything a session tried out, because it ended.
 * @param session MCP session id.
 */
export function endPreviews(session: string): void {
  for (const { tabId, frameId } of previewed.get(session)?.values() ?? [])
    callEngine(tabId, frameId, 'previewReset', { selector: 'html', owner: session }).catch(
      () => undefined,
    );
  previewed.delete(session);
}
