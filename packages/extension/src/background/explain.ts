/** Explains through the debugger protocol which rules decide how elements look. */
import { markAttribute, PREVIEW_MARK } from '@mcp-chrome-pro/engine/marks';
import {
  decide,
  mistakes,
  openShorthands,
  stylesOfPart,
  type Decision,
  type Declaration,
  type MatchedStyles,
} from './cascade';
import { listen, send } from './debugger';
import { callEngine, type OperationContext } from './engine-client';
import { withMarked, withNodes, type RemoteElement } from './frame-scripts';
import { originalPlace, type MappedSheet } from './source-maps';
import { waiting } from './steps';

/** A stylesheet as the protocol announces it. */
interface SheetHeader extends MappedSheet {
  styleSheetId: string;
  startLine: number;
  isInline: boolean;
  isConstructed?: boolean;
  ownerNode?: number;
}

/** Lines that are longer are not written by people, so the line alone does not lead anywhere. */
const LONG_LINE = 500;

/** What to find out about an element. */
export interface Question {
  /** Properties as they are written in CSS, also shorthands; without them, all that the page sets. */
  props?: string[];
  /** Part of the element, for example `::before`. */
  pseudo?: string;
  /** States to pretend, for example `hover`. */
  states?: string[];
}

/** What is known about an element's styles. */
export interface Explanation {
  /** What decides about each longhand. */
  decisions: Map<string, Decision>;
  /** Computed values of the element, or of the part of it. */
  computed: Map<string, string>;
  /** Longhands of each property that was asked for. */
  longhands: Map<string, string[]>;
  /** Declarations that the browser does not understand. */
  mistakes: Declaration[];
  /** Where a declaration is written; known for all declarations here. */
  place: (declaration: Declaration) => string;
  /** Whether a declaration is only being tried out, by whomever. */
  isTried: (declaration: Declaration) => boolean;
}

/** Answers questions about the elements that have a mark. */
export interface Explainer {
  /**
   * Explain one element.
   * @param number Its number, see `markAttribute`.
   * @param question What to find out.
   * @returns The explanation; undefined when the element is gone.
   */
  explain(number: number, question?: Question): Promise<Explanation | undefined>;
  /** File of the component that rendered an element, see `componentFile`. */
  file(number: number): Promise<string | undefined>;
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

/** Runs in the page: say which longhands properties stand for. */
function expandInPage(this: Element, names: string[]): [string, string[]][] {
  const { style } = this.ownerDocument.implementation.createHTMLDocument('').createElement('i');
  return names.map((name) => {
    style.cssText = '';
    style.setProperty(name, 'initial');
    return [name, name.startsWith('--') || !style.length ? [name] : [...style]];
  });
}

/** Runs in the page: read the styles of a part of an element. */
function valuesInPage(this: Element, pseudo: string): [string, string][] {
  const style = getComputedStyle(this, pseudo);
  return [...style].map((name) => [name, style.getPropertyValue(name)]);
}

/**
 * Say where a declaration is written.
 * @param declaration The declaration.
 * @param header Its stylesheet.
 * @param file Source file that a development server names for the stylesheet.
 * @param origin Origin of the page; addresses of the page's own site are shown without it.
 */
export function placeOf(
  { line = 0, column = 0 }: Pick<Declaration, 'line' | 'column'>,
  header: SheetHeader | undefined,
  file: string | undefined,
  origin: string,
): string {
  const place = `${line + 1}${column > LONG_LINE ? `:${column + 1}` : ''}`;
  // Lines of compiled styles say nothing about their source.
  if (file) return /\.css$/.test(file) ? `${file}:${place}` : file;
  if (!header) return '';
  if (!header.sourceURL) return 'added by a script';
  const url = header.sourceURL.replace(/[?#].*$/, '');
  const address = url.startsWith(`${origin}/`) ? url.slice(origin.length) : url;
  // Lines of a <style> element are counted from its own start.
  if (header.isInline) return `<style> in ${address}:${header.startLine + line + 1}`;
  return `${address}:${place}`;
}

/** Runs in the page: list what is around an element, also around the shadow roots it is in. */
function ancestorsInPage(this: Element): Element[] {
  const around: Element[] = [];
  for (let node: Node | null = this; node; node = node.parentNode ?? (node as ShadowRoot).host) {
    if (node !== this && node instanceof Element) around.push(node);
  }
  return around;
}

/**
 * Pretend that the user points at an element or has put the focus into it.
 * @param ask Sends commands; the domains `DOM` and `CSS` are on, and the states end with `CSS`.
 * @param objectId The element.
 * @param states For example `hover`.
 */
async function forceStates(ask: Ask, objectId: string, states: string[]): Promise<void> {
  const force = async (id: string, forcedPseudoClasses: string[]) => {
    const { nodeId } = await ask('DOM.requestNode', { objectId: id });
    await ask('CSS.forcePseudoState', { nodeId, forcedPseudoClasses });
  };
  await force(objectId, states);
  // Whoever points at an element also points at everything around it.
  const around = states
    .filter((state) => /^(?:hover|active|focus-within|focus)$/.test(state))
    .map((state) => (state === 'focus' ? 'focus-within' : state));
  if (!around.length) return;
  const params = { objectId, functionDeclaration: String(ancestorsInPage) };
  const { result: list } = await ask('Runtime.callFunctionOn', params);
  const { result: entries } = await ask('Runtime.getProperties', {
    objectId: list.objectId,
    ownProperties: true,
  });
  for (const { name, value } of entries)
    if (/^\d+$/.test(name) && value?.objectId) await force(value.objectId, around);
}

/** Sends a command to the process that has the elements. */
type Ask = <T = any>(method: string, params?: object) => Promise<T>;

/**
 * Prepare to answer questions about elements.
 * @param ask Sends commands; the domains `DOM` and `CSS` are on.
 * @param sheets Stylesheets by id.
 * @param elements The elements by number.
 */
function explainerOf(
  ask: Ask,
  sheets: Map<string, SheetHeader>,
  elements: Map<number, RemoteElement>,
): Explainer {
  const inPage = async (objectId: string, fn: Function, ...args: unknown[]) => {
    const params = {
      objectId,
      functionDeclaration: String(fn),
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
    };
    return (await ask('Runtime.callFunctionOn', params)).result?.value;
  };
  const once = <T>(find: (id: string) => Promise<T>) => {
    const known = new Map<string, Promise<T>>();
    return (id: string) => {
      if (!known.has(id)) known.set(id, find(id));
      return known.get(id)!;
    };
  };
  /** Source file that a development server names for a stylesheet. */
  const fileOf = once(async (id) => {
    const owner = sheets.get(id)?.ownerNode;
    if (!owner) return undefined;
    const described = await ask('DOM.describeNode', { backendNodeId: owner }).catch(
      () => undefined,
    );
    const attributes: string[] = described?.node.attributes ?? [];
    const at = attributes.indexOf('data-vite-dev-id');
    return at < 0 ? undefined : attributes[at + 1].replace(/\?.*$/, '');
  });
  /**
   * Ask the browser about an element. Large pages take their time for that, and following variables
   * asks for the same element again and again.
   */
  const asked = new Map<string, Promise<[MatchedStyles, [string, string][], string]>>();
  const answersFor = (key: string, objectId: string, { pseudo, states }: Question) => {
    const find = async (): Promise<[MatchedStyles, [string, string][], string]> => {
      const { nodeId } = await ask('DOM.requestNode', { objectId });
      if (states?.length) await forceStates(ask, objectId, states);
      return Promise.all([
        ask<MatchedStyles>('CSS.getMatchedStylesForNode', { nodeId }),
        pseudo
          ? inPage(objectId, valuesInPage, pseudo)
          : ask('CSS.getComputedStyleForNode', { nodeId }).then(({ computedStyle }) =>
              computedStyle.map(({ name, value }: any) => [name, value]),
            ),
        inPage(objectId, function (this: Element) {
          return this.ownerDocument.defaultView!.location.origin;
        }),
      ]);
    };
    if (!asked.has(key)) asked.set(key, find());
    return asked.get(key)!;
  };
  /** Whether a stylesheet has styles that somebody is trying out. */
  const isPreview = once(async (id) => {
    if (!sheets.get(id)?.isConstructed) return false;
    const asking = ask('CSS.getStyleSheetText', { styleSheetId: id });
    // The page may have thrown it away meanwhile.
    const { text } = await asking.catch(() => ({ text: '' }));
    return text.slice(0, 200).includes(PREVIEW_MARK);
  });

  return {
    async file(number) {
      const element = elements.get(number);
      return element && inPage(element.objectId, componentFile).catch(() => undefined);
    },
    async explain(number, { props, pseudo, states } = {}) {
      const element = elements.get(number);
      if (!element) return undefined;
      const { objectId } = element;
      const key = [number, pseudo, ...(states ?? [])].join(' ');
      const [answer, values, origin] = await answersFor(key, objectId, { pseudo, states });
      const matched = pseudo ? stylesOfPart(answer, pseudo.replace(/^::/, '')) : answer;
      const computed = new Map<string, string>(values);
      const open = [...openShorthands(matched), ...(props ?? [])];
      const longhands = new Map<string, string[]>(
        open.length ? await inPage(objectId, expandInPage, [...new Set(open)]) : [],
      );
      const wanted = props && [...new Set(props.flatMap((name) => longhands.get(name)!))];
      const decisions = decide(matched, wanted, longhands);
      const wrong = mistakes(matched);
      const used = [
        ...wrong,
        ...[...decisions.values()].flatMap(({ winner, losers }) =>
          winner ? [winner, ...losers] : losers,
        ),
      ];
      // Everything about places is found out now, so that describing them needs no waiting.
      const places = new Map<Declaration, string>();
      const tried = new Set<string>();
      const find = async (declaration: Declaration) => {
        const { sheet, line = 0, column = 0 } = declaration;
        if (!sheet) return;
        const header = sheets.get(sheet);
        if (await isPreview(sheet)) {
          tried.add(sheet);
          places.set(declaration, 'tried out with css.preview');
          return;
        }
        const file = await fileOf(sheet);
        const source =
          file || !header ? undefined : await originalPlace(ask, header, line, column, origin);
        places.set(declaration, source ?? placeOf(declaration, header, file, origin));
      };
      // All at once, because maps of large projects take a while to load.
      await Promise.all([...new Set(used)].map(find));
      return {
        decisions,
        computed,
        longhands,
        mistakes: wrong,
        place: (declaration) => places.get(declaration) ?? '',
        isTried: ({ sheet }) => !!sheet && tried.has(sheet),
      };
    },
  };
}

/**
 * Explain the styles of marked elements. The marks are removed, whatever happens.
 * @param ctx Tab, timeout and abort signal.
 * @param frameId Chrome frame id of their document.
 * @param token Token of the marks.
 * @param use Asks the questions.
 * @returns What `use` returns; rejects when the debugger is not available, and when the elements go
 *   away meanwhile.
 */
export async function explainMarked<T>(
  ctx: OperationContext,
  frameId: number,
  token: string,
  use: (explainer: Explainer) => Promise<T>,
): Promise<T> {
  const { tabId, signal } = ctx;
  const work = withMarked(
    tabId,
    token,
    async ({ sessionId }, all) => {
      const ask: Ask = (method, params = {}) => send(tabId, method, params, sessionId);
      const sheets = new Map<string, SheetHeader>();
      const stopListening = listen(tabId, (method, params, session) => {
        if (method === 'CSS.styleSheetAdded' && session === sessionId)
          sheets.set(params.header.styleSheetId, params.header);
      });
      try {
        const elements = new Map<number, RemoteElement>();
        await Promise.all(
          all.map(async (element) => {
            const functionDeclaration = `function () { const value = this.getAttribute('${markAttribute(token)}'); this.removeAttribute('${markAttribute(token)}'); return value; }`;
            const params = { objectId: element.objectId, functionDeclaration, returnByValue: true };
            const { result } = await ask('Runtime.callFunctionOn', params);
            elements.set(Number(result?.value ?? 0), element);
          }),
        );
        return await withNodes(tabId, sessionId, async () => {
          await ask('CSS.enable');
          try {
            return await use(explainerOf(ask, sheets, elements));
          } finally {
            await ask('CSS.disable').catch(() => undefined);
          }
        });
      } finally {
        stopListening();
      }
    },
    signal,
  );
  try {
    return await waiting(ctx, 'Chrome to explain the styles', work);
  } catch (error) {
    await callEngine(tabId, frameId, 'unmark', { tokens: [token] }).catch(() => undefined);
    throw error;
  }
}
