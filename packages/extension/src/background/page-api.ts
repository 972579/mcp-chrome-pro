/** Methods the script sandbox can call. Each one works on an explicit tab. */
import type { ImageContent } from '@mcp-chrome-pro/protocol';
import type { Expectation, LayoutReport, ReadKind } from '@mcp-chrome-pro/engine';
import * as actions from './actions';
import { STANDSTILL } from './actions';
import { sleep, untilAborted, within } from './clock';
import { activate, send, steady } from './debugger';
import type { DialogPolicy, DialogRecord } from './dialogs';
import { listFrames, nextChange, runEngine, type OperationContext } from './engine-client';
import { ToolError } from './errors';
import { subscribe, unsubscribe } from './events';
import * as files from './files';
import { markedElements } from './files';
import { evaluateInFrame } from './frame-scripts';
import { handOff } from './handoff';
import { isNews, noteTold } from './hints';
import { readConsole, type ConsoleOptions } from './console';
import {
  heldMask,
  insertText,
  keyDown,
  keyUp,
  modifierMask,
  pressKey,
  releaseKeys,
} from './keyboard';
import {
  requestExpression,
  startNetwork,
  stopNetwork,
  type NetworkOptions,
  type NetworkResultOptions,
  type RequestOptions,
} from './network';
import { startGif, stopGif, type GifOptions } from './gif';
import * as navigation from './navigation';
import { compareStyles, measure } from './measure';
import { pickElement } from './picker';
import { refusePrivateUrl } from './private-pages';
import { addRoute, fetchRoute, removeRoutes } from './routes';
import { pictureTaken, pretendScale, takeScreenshot, type ScreenshotOptions } from './screenshot';
import type { ScriptEvents } from './script-events';
import { waiting, type Step } from './steps';
import { limitText, takeSnapshot, type SnapshotOptions } from './snapshot';
import { FORGET_MS } from './snapshot-diff';
import {
  beginChoice,
  openUrl,
  pageInfo,
  parseUrl,
  requireTab,
  resolveTab,
  type Choice,
  type Claims,
  type PageInfo,
  type TabSpec,
} from './tabs';
import { redactHeaders } from './redact';
import { diffMark, markPage, type DiffOptions, type MarkOptions } from './visual';
import {
  exportPreviews,
  inspect,
  previewStyles,
  resetPreview,
  undoPreview,
  verifyPreviews,
} from './styles';
import { compareVariants, type VariantOptions } from './variants';
import { analyzeTrace, startTrace, stopTrace } from './trace';
import { expectResponses, forgetResponses, nextResponse, waitForNetworkIdle } from './traffic';
import { globToRegex, type UrlPattern } from '../url-pattern';

const DEFAULT_ACTION_TIMEOUT_MS = 5000;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 20_000;
/** Most images one script can attach. */
const MAX_IMAGES = 10;

/** State of one script run that the methods share. */
export interface Run {
  /** Tells the script from all others, also from those before a restart of the extension. */
  id: string;
  session: string;
  signal: AbortSignal;
  images: ImageContent[];
  notes: string[];
  /** Dialogs that appeared, by tab. */
  dialogs: Map<number, DialogRecord[]>;
  /** What `onDialog` announced, by tab: accepting them in one says nothing about another. */
  dialogPolicies: Map<number, DialogPolicy>;
  /** Time limit of the whole script. */
  timeoutMs: number;
  /** When its client sent it, which can be long before it started. */
  sentAt: number;
  /** Delivers what the script listens to. */
  events: ScriptEvents;
  /** Listeners that decide about dialogs, by tab. */
  dialogListeners: Map<number, string>;
  /** Whether the user has the tab at the moment, so that dialogs are theirs to answer. */
  handedOver: boolean;
  /** Whether the script has ended. Calls that it did not wait for may still be at work. */
  ended: boolean;
  /** Milliseconds the script spent in fixed waits. */
  slept: number;
  /**
   * Iframes that the last `page.frames()` left out, by their `src`. Scripts call it in loops until a
   * frame is there, so the earlier calls do not count.
   */
  unread?: { tabId: number; addresses: string[] };
  /** Window sizes that differ from the user's, by tab, see `setViewportSize`. */
  resized: Map<number, Resized>;
  /** Tabs that pretend another colour scheme or medium, see `emulateMedia`. */
  restyled: Set<number>;
  /** Changes of the main document that a polling loop of the script has seen, by tab. */
  seen: Map<number, number>;
  /**
   * The page call that starts right now. Set only until its method waits for the first time, so
   * that calls which run at the same time are not mixed up; `context` keeps it for later.
   */
  starting?: Step;
  /**
   * Register work to do when the run ends, however it ends; at once when it has ended already. The
   * next script on the tab waits for a returned promise, which must not reject.
   */
  defer(cleanup: () => void | Promise<void>): void;
  /**
   * Prepare a tab the script starts using: wait until no other script uses it, hold the debugger
   * and answer dialogs.
   */
  useTab(tabId: number): Promise<void>;
  /**
   * Find a tab, prepare it like `useTab`, and make it the session's current one. When another script
   * had to finish first and has left the page that was found, the tab is let go and `find` is asked
   * again. A tab that the client has chosen since the first time stays the current one.
   * @param find Finds the tab; rejects when there is none.
   * @returns What was found last. Its address and title may have changed since then.
   */
  useFound<T extends Choice>(find: () => Promise<T>): Promise<T>;
  /** Whether the script has a tab already. */
  hasTab(tabId: number): boolean;
  /**
   * Tabs that the script needs as they are when it opens an address: those with a call under way
   * and, when it works on several at the same time, those that it has just used.
   * @param isAlone False when the script is opening another address already.
   */
  claims(isAlone: boolean): Claims;
}

type Options = Record<string, any>;

/**
 * Build the context of one operation. A method has to do this before it waits for anything, or the
 * error about the time limit cannot tell what the operation was waiting for.
 * @param run Current run.
 * @param tabId Target tab.
 * @param options Call options; `timeout` overrides the default.
 * @param fallback Default timeout.
 */
function context(
  run: Run,
  tabId: number,
  options?: Options,
  fallback = DEFAULT_ACTION_TIMEOUT_MS,
): OperationContext {
  const timeout = options?.timeout;
  return {
    tabId,
    signal: run.signal,
    timeoutMs: typeof timeout === 'number' && timeout >= 0 ? timeout : fallback,
    eager: timeout === undefined,
    step: run.starting,
    script: run.id,
  };
}

/**
 * Wait until the debugging bar has stopped moving the page, see `steady`.
 * @param ctx Context of the operation that needs it.
 */
async function standStill(ctx: OperationContext): Promise<void> {
  await waiting(ctx, STANDSTILL, steady(ctx.tabId));
}

/**
 * What page code uses to find out where something is or how high it is. The debugging bar changes
 * only the height of a page, so widths are not among them: scripts mostly use `offsetWidth` to see
 * whether an element is visible, and `getClientRects().length` serves for the same.
 */
const MEASURES =
  /\b(?:getBoundingClientRect|getBoxQuads|offset(?:Top|Height)|client(?:Top|Height)|scroll(?:Top|Height|Y|To|By|IntoView\w*)|pageYOffset|(?:inner|outer)Height|visualViewport|screenY|(?:element|elements|caret\w+)FromPoint|IntersectionObserver|ResizeObserver|matchMedia)\b|\bgetClientRects\(\)(?!\s*\.length)|\bgetComputedStyle\b[\s\S]*(?:height|top|bottom|inset|transform)/i;

/**
 * Whether page code depends on vertical positions or heights, which are wrong while the debugging
 * bar moves the page. All other code can run at once.
 * @param source Source of the function or expression. What the functions of the page do that it
 *   calls is not known; they have to cope with a window that changes its size anyway.
 */
export function measuresPage(source: string): boolean {
  return MEASURES.test(source);
}

/**
 * Read the text that a script wants to enter. A missing value is usually a mistake further up in
 * the script; it must neither empty a field nor be typed as the word "undefined".
 * @param value Text or number; `null` arrives as `undefined`.
 * @param method Method of the script, for the message.
 * @returns The text; throws when there is none.
 */
export function textToEnter(value: unknown, method: string): string {
  if (value !== undefined && value !== null) return String(value);
  throw new ToolError(
    `${method} got undefined or null instead of a text, so nothing was entered. Check where the value comes from; to empty a field, use "" or clear().`,
  );
}

/** Window size that a script asks for. */
export interface ViewportSize {
  width: number;
  height: number;
  /** Lay the page out as on a phone, with touch instead of a mouse. */
  mobile?: boolean;
  /** Pixels of the screen per CSS pixel; that of the user's screen by default. */
  scale?: number;
}

/**
 * Tell the page whether the screen can be touched. Scrollbars of phones show up when the page
 * changes and fade again, which pictures of the page must not depend on, so there are none.
 */
const emulateTouch = (tabId: number, enabled: boolean) =>
  Promise.all([
    send(tabId, 'Emulation.setTouchEmulationEnabled', { enabled, maxTouchPoints: enabled ? 5 : 1 }),
    send(tabId, 'Emulation.setScrollbarsHidden', { hidden: enabled }),
  ]);

/** Longest time for a page to say how large its window is. */
const WINDOW_SIZE_MS = 500;

/**
 * Size of the window as the page sees it now. The pixel ratio is not in it: it changes earlier.
 * @param tabId Target tab.
 * @returns For example `390x844`; undefined when the page does not say, because it is being loaded
 *   again or hangs. Never rejects.
 */
async function windowSize(tabId: number): Promise<string | undefined> {
  const expression = 'innerWidth + "x" + innerHeight';
  const asking = send(tabId, 'Runtime.evaluate', { expression }).then(
    ({ result }) => result.value as string,
    () => undefined,
  );
  return within(asking, WINDOW_SIZE_MS, undefined);
}

/** What a script has made of the window of a tab. */
export interface Resized extends ViewportSize {
  /** Width of the window itself, as the page saw it; undefined when it did not say. */
  own?: number;
}

/** The script that has given each tab the size it has now. A later one may take over. */
const resizedBy = new Map<number, Run>();
/** Time for a page to notice another size, which it does a moment after the command has returned. */
const NOTICE_MS = 250;
/** The same when it is known what to wait for. A tab opened a moment ago needs `NOTICE_MS` alone. */
const RESTORE_MS = 1000;

/**
 * Give a page the size of its window back, unless another script has given it a size since then.
 * Chrome tells the page of a background tab only when it is shown, so until then it would stay as
 * narrow as a phone; an activated tab counts as shown.
 * @param run Script that has changed the size, or was about to.
 * @param tabId Target tab.
 * @param resized Size that the page has now, and the width to wait for. A page that gets its window
 *   back can have the first size of the script again for some milliseconds, so a change alone does
 *   not say that it is over. The height does not count, because the debugging bar changes it.
 * @returns Resolves when the page has noticed, or does not say what it sees. Never rejects: the tab
 *   may be gone.
 */
async function restoreViewport(run: Run, tabId: number, resized: Resized): Promise<void> {
  const { width, height, own } = resized;
  try {
    await activate(tabId);
    await pictureTaken(tabId);
    if (resizedBy.get(tabId) !== run) return;
    resizedBy.delete(tabId);
    pretendScale(tabId);
    await Promise.all([
      send(tabId, 'Emulation.clearDeviceMetricsOverride'),
      emulateTouch(tabId, false),
    ]);
  } catch {
    // Without a connection there is no other size, either.
    return;
  }
  const deadline = Date.now() + (own === undefined ? NOTICE_MS : RESTORE_MS);
  while (Date.now() < deadline) {
    const now = await windowSize(tabId);
    if (now === undefined) return;
    if (now !== `${width}x${height}` && (own === undefined || parseInt(now) === own)) return;
    await sleep(10);
  }
}

/** Most window sizes that `layout` looks at. */
const MAX_WIDTHS = 6;
/** Windows that are narrower are taken for phones. */
const PHONE_WIDTH = 600;
/** Time for a page to arrange itself in a window of another size. */
const RESIZED_MS = 120;

/** An element as `css.compare` gets it. */
interface TabElement {
  tabId: number;
  selector: string;
}

/** Most addresses in the note about iframes that `page.frames()` left out. */
const MAX_UNREAD_NAMED = 3;

/**
 * Address of an iframe as the client is told it. The query is cut off, because it is long and may
 * contain credentials.
 * @param address The `src` as written in the page; empty when it has none.
 * @returns At most 100 characters, never empty.
 */
const nameOfUnread = (address: string) =>
  address.replace(/[?#].*$/s, '').slice(0, 100) || '(no address)';

/**
 * Tell a script which iframes are missing from the result of `page.frames()`.
 * @param addresses The `src` of each, as written in the page; empty when it has none.
 * @returns One line, see `nameOfUnread`.
 */
export function describeUnread(addresses: string[]): string {
  const names = addresses.slice(0, MAX_UNREAD_NAMED).map(nameOfUnread);
  const more = addresses.length - names.length;
  const which = names.join(', ') + (more > 0 ? ` and ${more} more` : '');
  const [what, state] =
    addresses.length === 1
      ? ['1 iframe', 'has not loaded or does not answer']
      : [`${addresses.length} iframes`, 'have not loaded or do not answer'];
  return `Note: page.frames() left out ${what} that ${state}: ${which}`;
}

/**
 * Tell a client which iframes its script did not get, unless it was told the name of all of them.
 * What the note names is remembered for the session, see `noteTold`.
 * @param session MCP session id.
 * @param unread What `page.frames()` left out, if anything.
 * @returns The note, with those first that are new to the client, because it names only some. Undefined
 *   when there is nothing new to say.
 */
export function noteUnread(session: string, unread: Run['unread']): string | undefined {
  if (!unread) return undefined;
  const { tabId, addresses } = unread;
  const topicOf = (address: string) => `iframe ${tabId} ${nameOfUnread(address)}`;
  const news = addresses.filter((address) => isNews(session, topicOf(address), FORGET_MS));
  if (!news.length) return undefined;
  const sorted = [...news, ...addresses.filter((address) => !news.includes(address))];
  noteTold(session, sorted.slice(0, MAX_UNREAD_NAMED).map(topicOf));
  return describeUnread(sorted);
}

/**
 * Trigger a navigation and wait for it.
 * @param run Current run.
 * @param tabId Target tab.
 * @param options `waitUntil` and `timeout`.
 * @param trigger Starts the navigation.
 */
async function navigate(
  run: Run,
  tabId: number,
  options: Options | undefined,
  trigger: () => Promise<unknown>,
): Promise<PageInfo> {
  const { timeoutMs } = context(run, tabId, options, DEFAULT_NAVIGATION_TIMEOUT_MS);
  const since = navigation.mark();
  await trigger();
  const deadline = Date.now() + timeoutMs;
  const state = options?.waitUntil ?? 'load';
  const idle = state === 'networkidle';
  await navigation.waitForNavigation(tabId, since, idle ? 'load' : state, timeoutMs, run.signal);
  if (idle) await waitForNetworkIdle(tabId, Math.max(0, deadline - Date.now()), run.signal);
  return pageInfo(await requireTab(tabId));
}

/**
 * Wait until the current document has reached a load state.
 * @param run Current run.
 * @param tabId Target tab.
 * @param state `commit`, `domcontentloaded`, `load`, or `networkidle` for a loaded page that has
 *   stopped sending requests.
 * @param timeoutMs Time limit.
 */
async function waitForState(
  run: Run,
  tabId: number,
  state: navigation.LoadState | 'networkidle',
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const idle = state === 'networkidle';
  await navigation.waitForLoadState(tabId, idle ? 'load' : state, timeoutMs, run.signal);
  if (idle) await waitForNetworkIdle(tabId, Math.max(0, deadline - Date.now()), run.signal);
}

/**
 * Methods that only look at a page. They leave a background tab as it is; all others activate it
 * first, see `activate`. `layout` does so by itself when it changes the size of the window.
 */
export const readOnlyMethods = new Set([
  'info',
  'read',
  'evaluate',
  'evaluateOn',
  'evaluateInFrame',
  'frames',
  'inspect',
  'layout',
  'visual.mark',
  'visual.diff',
  'css.preview',
  'css.reset',
  'css.export',
  'css.undo',
  'css.verify',
  'css.variants',
  'css.compare',
  'measure',
  'markdown',
  'snapshot',
  'screenshot',
  'console',
  'network.start',
  'network.stop',
  'request',
  'response.expect',
  'response.forget',
  'response.body',
  'events.on',
  'events.off',
  'events.answer',
  'route.add',
  'route.remove',
  'route.fetch',
  'emulateMedia',
  'handoff',
  'trace.analyze',
  'onDialog',
  'dialogs',
  'save',
  'download.expect',
  'download.forget',
  'popup.expect',
  'close',
  'tabs.list',
  'tabs.open',
  'tabs.use',
]);

/**
 * Whether the tab may show another address after a call. Scripts in the page can navigate, too.
 * @param method Method name.
 */
export function mayNavigate(method: string): boolean {
  return !readOnlyMethods.has(method) || /^(?:evaluate|handoff$)/.test(method);
}

/**
 * Methods that do not touch what a page shows, so they are allowed on any tab. All others are
 * refused on local files and extension pages, see `refusePrivateUrl`.
 */
export const anyTabMethods = new Set([
  'info',
  'goto',
  'bringToFront',
  'close',
  'tabs.list',
  'tabs.open',
  'tabs.use',
]);

/** Methods that do nothing with the tab they are called on, so that they need not wait for it. */
export const tablessMethods = new Set(['info', 'tabs.list', 'tabs.open', 'tabs.use']);

/** Methods by name. The first two parameters come from the runner, the rest from the script. */
export const pageMethods: Record<
  string,
  (run: Run, tabId: number, ...args: any[]) => Promise<unknown>
> = {
  // Navigation
  goto: (run, tabId, url: string, options?: Options) =>
    navigate(run, tabId, options, () => chrome.tabs.update(tabId, { url: parseUrl(url).href })),
  reload: (run, tabId, options?: Options) =>
    navigate(run, tabId, options, () => chrome.tabs.reload(tabId)),
  goBack: (run, tabId, options?: Options) =>
    navigate(run, tabId, options, () => chrome.tabs.goBack(tabId)),
  goForward: (run, tabId, options?: Options) =>
    navigate(run, tabId, options, () => chrome.tabs.goForward(tabId)),
  info: async (_run, tabId) => pageInfo(await requireTab(tabId)),
  async waitForURL(
    run,
    tabId,
    pattern: { regex?: string; flags?: string; glob?: string },
    options?: Options,
  ) {
    const { timeoutMs } = context(run, tabId, options, DEFAULT_NAVIGATION_TIMEOUT_MS);
    const deadline = Date.now() + timeoutMs;
    const regex =
      pattern.regex !== undefined
        ? new RegExp(pattern.regex, pattern.flags)
        : globToRegex(pattern.glob ?? '');
    await navigation.waitForUrl(
      tabId,
      (url) => regex.test(url),
      timeoutMs,
      pattern.glob ?? String(regex),
      run.signal,
    );
    const left = Math.max(deadline - Date.now(), 0);
    await waitForState(run, tabId, options?.waitUntil ?? 'domcontentloaded', left);
    return pageInfo(await requireTab(tabId));
  },
  async waitForLoadState(run, tabId, state = 'load', options?: Options) {
    const { timeoutMs } = context(run, tabId, options, DEFAULT_NAVIGATION_TIMEOUT_MS);
    await waitForState(run, tabId, state, timeoutMs);
    return pageInfo(await requireTab(tabId));
  },
  /**
   * Pause. `fixed` marks waits the script asked for. Others are steps of a polling loop, which goes
   * on as soon as the page changes.
   */
  async sleep(run, tabId, ms: number, fixed?: boolean) {
    const duration = Math.max(0, Number(ms) || 0);
    if (fixed) run.slept += duration;
    const pause = sleep(duration, run.signal);
    if (fixed) return pause;
    const change = nextChange(tabId, 0, run.seen.get(tabId), duration).then((version) => {
      if (version !== undefined) run.seen.set(tabId, version);
    });
    await Promise.race([pause, change]);
  },
  async 'response.expect'(run, tabId, pattern?: UrlPattern) {
    const token = await expectResponses(tabId, pattern);
    run.defer(() => forgetResponses(token));
    return token;
  },
  'response.wait': (run, tabId, token: string, index: number, options?: Options) => {
    const { timeoutMs } = context(run, tabId, options, DEFAULT_NAVIGATION_TIMEOUT_MS);
    const { until, isJudged, isPatient } = options ?? {};
    return nextResponse(token, index, timeoutMs, until, run.signal, isJudged, isPatient);
  },
  /** End a wait early. Otherwise it reads every further match, although nobody asks for them. */
  'response.forget': async (_run, _tabId, token: string) => forgetResponses(token),
  /** Body of a response that an event announced. */
  'response.body': (run, _tabId, key: string) => untilAborted(run.events.body(key), run.signal),

  // Events and routes
  'events.on': (run, tabId, listener: string, name: string) =>
    subscribe(run, tabId, listener, name),
  'events.off': async (run, _tabId, listener: string) => unsubscribe(run, listener),
  /** Decision of a listener about a dialog or a request. */
  'events.answer': async (run, _tabId, question: string, answer: unknown) =>
    run.events.answer(question, answer),
  'route.add': (run, tabId, id: string, pattern?: UrlPattern) => addRoute(run, tabId, id, pattern),
  'route.remove': async (run, tabId, ids: string[]) => removeRoutes(run, tabId, ids),
  'route.fetch': (run, tabId, question: string, overrides?: Options) =>
    fetchRoute(run, tabId, question, overrides),

  // Actions
  click: (run, tabId, selector, options?: Options) =>
    actions.click(context(run, tabId, options), selector, options),
  fill: (run, tabId, selector, value, options?: Options) =>
    actions.fill(context(run, tabId, options), selector, textToEnter(value, 'fill'), {
      force: options?.force,
      strict: options?.strict,
    }),
  press: (run, tabId, selector, key, options?: Options) =>
    actions.press(context(run, tabId, options), selector ?? undefined, key),
  type: (run, tabId, selector, text, options?: Options) =>
    actions.type(
      context(run, tabId, options),
      selector ?? undefined,
      textToEnter(text, selector ? 'pressSequentially' : 'keyboard.type'),
      options?.delay,
    ),
  setChecked: (run, tabId, selector, checked, options?: Options) =>
    actions.setChecked(context(run, tabId, options), selector, checked, options),
  selectOption: (run, tabId, selector, values, options?: Options) =>
    actions.select(
      context(run, tabId, options),
      selector,
      Array.isArray(values) ? values : [values],
    ),
  hover: (run, tabId, selector, options?: Options) =>
    actions.hover(context(run, tabId, options), selector, options),
  focus: async (run, tabId, selector, options?: Options) => {
    await runEngine(context(run, tabId, options), 'focus', { selector }, `focus "${selector}"`);
  },
  scroll: async (run, tabId, selector, options?: Options) => {
    await runEngine(
      context(run, tabId, options),
      'scroll',
      { selector },
      `scroll to "${selector}"`,
    );
  },
  drag: (run, tabId, from, to, options?: Options) =>
    actions.drag(context(run, tabId, options), from, to, options?.steps),
  dispatchEvent: async (run, tabId, selector, type, init, options?: Options) => {
    await runEngine(
      context(run, tabId, options),
      'dispatchEvent',
      { selector, type, init },
      `dispatch ${type}`,
    );
  },
  insertText: (_run, tabId, text) => insertText(tabId, textToEnter(text, 'keyboard.insertText')),
  pressKey: async (run, tabId, key) => {
    const since = navigation.mark();
    await pressKey(tabId, key);
    await navigation.settle(tabId, since, run.signal);
  },
  /** Hold a key down until `keyUp`, at the latest until the script ends. */
  keyDown: async (run, tabId, key: string) => {
    run.defer(() => releaseKeys(tabId));
    await keyDown(tabId, key);
  },
  keyUp: (_run, tabId, key: string) => keyUp(tabId, key),
  selectText: async (run, tabId, selector, options?: Options) => {
    const what = `select the text of "${selector}"`;
    await runEngine(context(run, tabId, options), 'selectText', { selector }, what);
  },
  /** Send one raw mouse event, or a click, to a point the script chose. Nothing checks what it hits. */
  async mouse(run, tabId, type: string, x: number, y: number, options: Options = {}) {
    await steady(tabId);
    run.signal.throwIfAborted();
    const button = options.button ?? 'left';
    const bits = { left: 1, right: 2, middle: 4 }[button as 'left'];
    if (type === 'click') return actions.clickAt(tabId, { x, y }, options);
    if (type === 'wheel') {
      await send(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX: options.deltaX ?? 0,
        deltaY: options.deltaY ?? 0,
        modifiers: heldMask(tabId),
      });
      return;
    }
    await send(tabId, 'Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: type === 'mouseMoved' && !options.pressed ? 'none' : button,
      buttons: type === 'mousePressed' || options.pressed ? bits : 0,
      clickCount: type === 'mouseMoved' ? 0 : 1,
      modifiers: modifierMask(options.modifiers) | heldMask(tabId),
    });
  },

  // Reading
  /** Read a property of an element. Positions are read when the page has stopped moving. */
  read: async (run, tabId, selector, kind: ReadKind, name?: string, options?: Options) => {
    const ctx = context(run, tabId, options);
    if (kind === 'box') await standStill(ctx);
    return actions.read(ctx, selector, kind, name ?? undefined, options?.strict);
  },
  waitFor: async (run, tabId, selector, state = 'visible', options?: Options) => {
    await runEngine(
      // The script expects the element to come later, so an idle page is no reason to stop.
      { ...context(run, tabId, options), eager: false },
      'waitFor',
      { selector, state, strict: options?.strict },
      `wait for "${selector}" to be ${state}`,
    );
  },
  /** Wait until an assertion holds. `what` names it in the error. */
  expect: async (run, tabId, expectation: Expectation, what: string, options?: Options) => {
    await runEngine(
      // The script expects a change, so an idle page is no reason to stop.
      { ...context(run, tabId, options), eager: false },
      'expect',
      expectation,
      what,
    );
  },
  /** Evaluate in the page. Waits for the debugging bar when the code measures positions. */
  evaluate: async (run, tabId, source, isFunction, arg) => {
    const ctx = context(run, tabId);
    if (measuresPage(source)) await standStill(ctx);
    return actions.evaluate(ctx, source, isFunction, arg);
  },
  /**
   * Evaluate a function with an element, or all matching elements, as its first argument. Waits for
   * the debugging bar like `evaluate`.
   */
  async evaluateOn(
    run,
    tabId,
    selector: string,
    source: string,
    arg: unknown,
    all: boolean,
    options?: Options,
  ) {
    const ctx = context(run, tabId, options);
    if (measuresPage(source)) await standStill(ctx);
    const token = crypto.randomUUID();
    const { target } = await runEngine(
      ctx,
      all ? 'markAll' : 'mark',
      { selector, token, strict: options?.strict },
      `evaluate on "${selector}"`,
    );
    const argument = arg === undefined ? 'undefined' : JSON.stringify(arg);
    const expression = `(async () => {
      const found = ${markedElements(token)};
      if (!found.length && !${all}) throw new Error('The element is gone');
      return (${source})(${all ? 'found' : 'found[0]'}, ${argument});
    })()`;
    return target.frameId
      ? evaluateInFrame(ctx, target.frameId, expression)
      : actions.evaluate(ctx, expression, false, undefined);
  },
  /**
   * Iframes of the page with their addresses. Those that cannot be read are left out, and a note in
   * the result says so, see `noteUnread`; otherwise a script would take them for not being on the page.
   */
  async frames(run, tabId) {
    const { frames, unread } = await listFrames(context(run, tabId));
    run.unread = { tabId, addresses: unread };
    return frames;
  },
  /** Evaluate in an iframe, given by the selector of its element. */
  async evaluateInFrame(run, tabId, selector: string, source: string, arg: unknown) {
    const ctx = context(run, tabId);
    if (measuresPage(source)) await standStill(ctx);
    const html = `${selector} >> internal:control=enter-frame >> html >> nth=0`;
    const { target } = await runEngine(
      ctx,
      'waitFor',
      { selector: html, state: 'attached' },
      'evaluate in the iframe',
    );
    const argument = arg === undefined ? '' : JSON.stringify(arg);
    return evaluateInFrame(ctx, target.frameId, `(${source})(${argument})`);
  },
  /** Explain size, layout and styles of an element. Waits for the debugging bar, see `read`. */
  async inspect(run, tabId, selector: string, options?: Options) {
    const ctx = context(run, tabId, options);
    await standStill(ctx);
    return inspect(ctx, selector, options);
  },
  /**
   * Look for problems in the layout of the page or of a part of it, also in windows of several
   * `widths`. Afterwards the window has the size it had before.
   */
  async layout(run, tabId, options?: Options) {
    const ctx = context(run, tabId, options);
    await standStill(ctx);
    const selector = options?.selector ?? 'body >> nth=0';
    const look = async () => {
      const arg = { selector, closely: options?.selector !== undefined };
      const { value } = await runEngine(ctx, 'problems', arg, 'layout');
      const { more, ...report } = value as LayoutReport;
      return more ? { ...report, moreProblems: more } : report;
    };
    const widths: number[] = [options?.widths ?? []].flat().map(Number).slice(0, MAX_WIDTHS);
    if (!widths.length) return look();
    if (widths.some((width) => !(width >= 100 && width <= 10_000)))
      throw new ToolError(
        'layout takes widths between 100 and 10000, for example [390, 768, 1440]',
      );
    const before = run.resized.get(tabId);
    const reports: Record<string, object> = {};
    try {
      for (const width of widths) {
        const height = options?.height ?? 900;
        const mobile = options?.mobile ?? width < PHONE_WIDTH;
        await pageMethods.setViewportSize(run, tabId, { width, height, mobile });
        // Pages that arrange things by script do so a moment after the window has changed.
        await sleep(RESIZED_MS, run.signal);
        reports[width] = await look();
      }
    } finally {
      if (!run.signal.aborted) await pageMethods.setViewportSize(run, tabId, before ?? null);
    }
    return reports;
  },
  /** Measure elements and how they lie to each other. Waits for the debugging bar, see `read`. */
  async measure(run, tabId, selectors: string[], options?: Options) {
    const ctx = context(run, tabId, options);
    await standStill(ctx);
    return measure(ctx, selectors);
  },
  /** Compare the styles of two elements, which may be in different tabs of the script. */
  async 'css.compare'(run, tabId, a: TabElement, b: TabElement, options?: Options) {
    const place = async ({ tabId: other, selector }: TabElement) => {
      if (!run.hasTab(other)) await run.useTab(other);
      refusePrivateUrl((await requireTab(other)).url);
      return { ctx: { ...context(run, other, options), step: undefined }, selector };
    };
    await standStill(context(run, tabId, options));
    return compareStyles(await place(a), await place(b));
  },
  async 'visual.mark'(run, tabId, name: string, options?: MarkOptions & Options) {
    const ctx = context(run, tabId, options);
    const { size, note } = await markPage(ctx, run.session, String(name), options);
    if (note) run.notes.push(note);
    return size;
  },
  async 'visual.diff'(run, tabId, name: string, options?: DiffOptions & Options) {
    const ctx = context(run, tabId, options);
    const { result, image, note } = await diffMark(ctx, run.session, String(name), options);
    if (note) run.notes.push(note);
    if (image && run.images.length < MAX_IMAGES) {
      run.images.push(image);
      run.notes.push(
        `Note: image ${run.images.length} shows "${name}" on the left and now on the right.`,
      );
    }
    return result;
  },
  'css.preview': (run, tabId, css: string, options?: Options) =>
    previewStyles(context(run, tabId, options), run.session, css, options?.frame),
  'css.reset': (run, tabId, id?: string, options?: Options) =>
    resetPreview(context(run, tabId, options), run.session, id, options?.frame),
  /** Show several styles in one picture, and leave the page as it was. */
  async 'css.variants'(
    run,
    tabId,
    variants: Record<string, string>,
    options?: VariantOptions & Options,
  ) {
    if (run.images.length >= MAX_IMAGES)
      throw new ToolError(`One script can attach at most ${MAX_IMAGES} images.`);
    const ctx = context(run, tabId, options);
    const { result, image } = await compareVariants(ctx, run.session, variants, options);
    run.images.push(image);
    run.notes.push(
      `Note: image ${run.images.length} shows the variants with their names. None of them is on the page now; page.css.preview() puts one there.`,
    );
    return result;
  },
  'css.undo': (run, tabId) => undoPreview(context(run, tabId), run.session),
  /** Compare the page's own styles with what was tried out. Waits for the debugging bar. */
  async 'css.verify'(run, tabId) {
    const ctx = context(run, tabId);
    await standStill(ctx);
    return verifyPreviews(ctx, run.session);
  },
  'css.export': (run, tabId, options?: Options) =>
    exportPreviews(context(run, tabId, options), run.session, options?.frame),
  snapshot: async (run, tabId, options?: SnapshotOptions & Options) =>
    (await takeSnapshot(context(run, tabId, options), options)).text,
  /** Main content of the page, or one element, as Markdown. */
  async markdown(run, tabId, options: Options = {}) {
    const { selector, links, maxChars = 20_000 } = options;
    const ctx = context(run, tabId, options);
    const arg = { selector, links: !!links, strict: options.strict };
    // Without a selector the engine looks for the content itself; `html` only names the frame.
    const { value } = selector
      ? await runEngine<string, 'markdown'>(ctx, 'markdown', arg, `markdown of "${selector}"`)
      : await runEngine<string, 'content'>(
          ctx,
          'content',
          { ...arg, selector: 'html' },
          'markdown',
        );
    return limitText(value, maxChars, 'Narrow it with selector, or raise maxChars.');
  },
  async screenshot(run, tabId, options?: ScreenshotOptions & Options) {
    if (run.images.length >= MAX_IMAGES)
      throw new ToolError(`One script can attach at most ${MAX_IMAGES} images.`);
    const { images, note } = await takeScreenshot(context(run, tabId, options), options);
    const first = run.images.length + 1;
    run.images.push(...images.slice(0, MAX_IMAGES - run.images.length));
    if (note) run.notes.push(note);
    const which = run.images.length > first ? `${first}-${run.images.length}` : first;
    return `[screenshot ${which} attached to the result]`;
  },

  // Developer tools
  console: (_run, tabId, options?: ConsoleOptions) => readConsole(tabId, options),
  'network.start': (run, tabId, options?: NetworkOptions) => startNetwork(run, tabId, options),
  'network.stop': (run, tabId, options?: NetworkResultOptions) => stopNetwork(run, tabId, options),
  /** Send a request from the page. Credential headers of the response are hidden. */
  async request(run, tabId, url: string, options?: RequestOptions) {
    const expression = requestExpression(url, options);
    const response = await actions.evaluate(context(run, tabId), expression, false, undefined);
    const { headers, ...rest } = response as { headers: Record<string, string> };
    return { ...rest, headers: redactHeaders(headers) };
  },

  /** Start a performance trace, without the layout work that the debugging bar causes. */
  'trace.start': async (run, tabId, options?: Options) => {
    await steady(tabId);
    return startTrace(run, tabId, options);
  },
  'trace.stop': (run, tabId, options?: Options) => stopTrace(run, tabId, options),
  'trace.analyze': (_run, _tabId, path: string, insight?: string) => analyzeTrace(path, insight),
  /** Start a recording, once all its frames will have the same size. */
  'gif.start': async (run, tabId, options?: GifOptions) => {
    await steady(tabId);
    return startGif(run, tabId, options);
  },
  'gif.stop': (run, tabId, options?: Options) => stopGif(run, tabId, options),
  pickElement: (run, tabId, prompt?: string) => pickElement(context(run, tabId), prompt),
  /** Let the user do a step that only they can do. */
  handoff: (run, tabId, message: string, options?: Options) =>
    handOff(run, context(run, tabId, options), message, options?.selector),

  // Files and new pages
  setInputFiles: (run, tabId, selector, value: string | string[], options?: Options) =>
    files.setInputFiles(context(run, tabId, options), selector, [value ?? []].flat()),
  /** Write data to a file, see `saveData`. */
  save: async (_run, _tabId, name: unknown, base64: string) => files.saveData(name, base64),
  /** Announce a download. Waits while another script expects one, see `expectDownload`. */
  'download.expect': async (run) => {
    const token = await files.expectDownload(run.signal);
    run.defer(() => files.forgetExpectation(token));
    return token;
  },
  /** End an announcement early, because the step that should start the download failed. */
  'download.forget': async (_run, _tabId, token: string) => files.forgetExpectation(token),
  'download.wait': (run, tabId, token: string, options?: Options) =>
    files.waitForDownload(context(run, tabId, options, DEFAULT_NAVIGATION_TIMEOUT_MS), token),
  'popup.expect': async (_run, tabId) => files.expectPopup(tabId),
  async 'popup.wait'(run, tabId, token: string, options?: Options) {
    const id = await files.waitForPopup(
      context(run, tabId, options, DEFAULT_NAVIGATION_TIMEOUT_MS),
      token,
    );
    await run.useTab(id);
    return pageInfo(await requireTab(id));
  },

  // Tab state
  onDialog: async (run, tabId, action: DialogPolicy['action'], text?: string) => {
    if (action !== 'accept' && action !== 'dismiss')
      throw new ToolError('onDialog needs "accept" or "dismiss"');
    run.dialogPolicies.set(tabId, { action, text });
  },
  dialogs: async (run, tabId) => run.dialogs.get(tabId) ?? [],
  bringToFront: async (_run, tabId) => {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab) await chrome.windows.update(tab.windowId, { focused: true });
  },
  /**
   * Pretend another colour scheme or medium until the script ends. It would end some time later
   * anyway, with the connection, and nobody could tell which one a later script sees.
   */
  emulateMedia: async (run, tabId, options: Options = {}) => {
    const { media, colorScheme, reducedMotion } = options;
    if (!run.restyled.has(tabId)) {
      run.restyled.add(tabId);
      const reset = { media: '', features: [] };
      run.defer(() =>
        send(tabId, 'Emulation.setEmulatedMedia', reset).then(
          () => undefined,
          () => undefined,
        ),
      );
    }
    await send(tabId, 'Emulation.setEmulatedMedia', {
      media: media ?? '',
      features: [
        { name: 'prefers-color-scheme', value: colorScheme ?? '' },
        { name: 'prefers-reduced-motion', value: reducedMotion ?? '' },
      ],
    });
  },
  close: async (_run, tabId) => {
    await chrome.tabs.remove(tabId);
  },
  /**
   * Pretend another window size until the script ends. The user's tab must not stay in the shape of
   * a phone, and how long the debugger stays connected after a script is not certain.
   */
  async setViewportSize(run, tabId, size: ViewportSize | null) {
    const before = run.resized.get(tabId);
    const giveBack = () => {
      const now = run.resized.get(tabId);
      run.resized.delete(tabId);
      return now && restoreViewport(run, tabId, now);
    };
    if (!size) return giveBack();
    const { width, height, scale = 0, mobile = false } = size;
    if (before === undefined) run.defer(giveBack);
    const resized: Resized = { ...size, own: before?.own };
    run.resized.set(tabId, resized);
    const seen = await windowSize(tabId);
    if (!before) resized.own = parseInt(seen ?? '') || undefined;
    // A page in the background does not draw, and what it arranges when it draws, such as charts,
    // would keep the old size.
    await activate(tabId);
    await pictureTaken(tabId);
    // From here to the command nothing can come between: a script that is stopped after that gives
    // the window its size back, and one that was stopped before has done so already.
    if (run.ended || run.signal.aborted) throw new ToolError('The script has already ended');
    resizedBy.set(tabId, run);
    pretendScale(tabId, scale);
    const metrics = { width, height, deviceScaleFactor: scale, mobile };
    await Promise.all([
      send(tabId, 'Emulation.setDeviceMetricsOverride', metrics),
      emulateTouch(tabId, mobile),
    ]);
    // There is nothing to wait for when the page has this size already, or does not say its size.
    const isSame =
      before?.width === width && before.height === height && (before.mobile ?? false) === mobile;
    if (isSame || seen === undefined) return;
    const deadline = Date.now() + NOTICE_MS;
    while (Date.now() < deadline && (await windowSize(tabId)) === seen) await sleep(10);
  },

  // Tabs
  'tabs.list': async () =>
    (await chrome.tabs.query({})).map((tab) => ({ ...pageInfo(tab), active: tab.active })),
  async 'tabs.open'(run, _tabId, url: string, options?: Options, isAlone = true) {
    const claims = run.claims(isAlone);
    const choice = beginChoice();
    const { tab, note } = await run.useFound(async () => {
      const opened = await openUrl(run.session, url, {
        newTab: options?.newTab,
        timeoutMs: options?.timeout,
        signal: run.signal,
        claims,
        sentAt: run.sentAt,
      });
      return { tab: { id: opened.tabId }, note: opened.note, foundAt: opened.url, choice };
    });
    if (note) run.notes.push(note);
    claims.add(tab.id);
    return pageInfo(await requireTab(tab.id));
  },
  async 'tabs.use'(run, _tabId, spec: TabSpec) {
    const find = () => resolveTab(run.session, spec ?? 'active', undefined, { isTentative: true });
    const { tab } = await run.useFound(find);
    // The script that was there before may have navigated a tab that is named by its number.
    return pageInfo(await requireTab(tab.id));
  },
};
