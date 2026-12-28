/** Methods the script sandbox can call. Each one works on an explicit tab. */
import type { ImageContent } from '@mcp-chrome-pro/protocol';
import type { ReadKind } from '@mcp-chrome-pro/engine';
import * as actions from './actions';
import { sleep } from './clock';
import { send, steady } from './debugger';
import type { DialogPolicy, DialogRecord } from './dialogs';
import { runEngine, type OperationContext } from './engine-client';
import { ToolError } from './errors';
import * as files from './files';
import { markedElements } from './files';
import { readConsole, type ConsoleOptions } from './console';
import { insertText, modifierMask, pressKey } from './keyboard';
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
import { pickElement } from './picker';
import { takeScreenshot, type ScreenshotOptions } from './screenshot';
import { takeSnapshot, type SnapshotOptions } from './snapshot';
import { openUrl, parseUrl, rememberTab, requireTab, resolveTab, type TabSpec } from './tabs';
import { redactHeaders } from './redact';
import { analyzeTrace, startTrace, stopTrace } from './trace';
import { expectResponses, forgetResponses, nextResponse, type ResponsePattern } from './traffic';

const DEFAULT_ACTION_TIMEOUT_MS = 5000;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 20_000;

/** State of one script run that the methods share. */
export interface Run {
  session: string;
  signal: AbortSignal;
  images: ImageContent[];
  notes: string[];
  dialogs: DialogRecord[];
  dialogPolicy?: DialogPolicy;
  /** Milliseconds the script spent in fixed waits. */
  slept: number;
  /** Register work to do when the run ends, however it ends. */
  defer(cleanup: () => void): void;
  /**
   * Prepare a tab the script starts using: wait until no other script uses it, hold the debugger
   * and answer dialogs.
   */
  useTab(tabId: number): Promise<void>;
}

type Options = Record<string, any>;

/** How a tab is described to the sandbox. */
export interface PageInfo {
  id: number;
  url: string;
  title: string;
}

/**
 * Describe a tab for the sandbox.
 * @param tab Chrome tab.
 */
export function pageInfo(tab: chrome.tabs.Tab): PageInfo {
  return { id: tab.id!, url: tab.url || tab.pendingUrl || '', title: tab.title ?? '' };
}

/**
 * Build the context of one operation.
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
  };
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
  const state = options?.waitUntil === 'networkidle' ? 'load' : (options?.waitUntil ?? 'load');
  await navigation.waitForNavigation(tabId, since, state, timeoutMs, run.signal);
  return pageInfo(await requireTab(tabId));
}

/**
 * Methods that only look at a page. They leave a background tab as it is; all others activate it
 * first, see `activate`.
 */
export const readOnlyMethods = new Set([
  'info',
  'read',
  'evaluate',
  'evaluateOn',
  'snapshot',
  'screenshot',
  'console',
  'network.start',
  'network.stop',
  'request',
  'response.expect',
  'response.forget',
  'trace.analyze',
  'onDialog',
  'dialogs',
  'download.expect',
  'download.forget',
  'popup.expect',
  'close',
  'tabs.list',
  'tabs.open',
  'tabs.use',
]);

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
    await navigation.waitForLoadState(
      tabId,
      options?.waitUntil ?? 'domcontentloaded',
      timeoutMs,
      run.signal,
    );
    return pageInfo(await requireTab(tabId));
  },
  async waitForLoadState(run, tabId, state = 'load', options?: Options) {
    const { timeoutMs } = context(run, tabId, options, DEFAULT_NAVIGATION_TIMEOUT_MS);
    await navigation.waitForLoadState(
      tabId,
      state === 'networkidle' ? 'load' : state,
      timeoutMs,
      run.signal,
    );
    return pageInfo(await requireTab(tabId));
  },
  /** Pause. `fixed` marks waits the script asked for, as opposed to steps of a polling loop. */
  async sleep(run, _tabId, ms: number, fixed?: boolean) {
    const duration = Math.max(0, Number(ms) || 0);
    if (fixed) run.slept += duration;
    await sleep(duration, run.signal);
  },
  async 'response.expect'(run, tabId, pattern?: ResponsePattern) {
    const token = await expectResponses(tabId, pattern);
    run.defer(() => forgetResponses(token));
    return token;
  },
  'response.wait': (run, tabId, token: string, index: number, options?: Options) => {
    const { timeoutMs } = context(run, tabId, options, DEFAULT_NAVIGATION_TIMEOUT_MS);
    return nextResponse(token, index, timeoutMs, run.signal);
  },
  /** End a wait early. Otherwise it reads every further match, although nobody asks for them. */
  'response.forget': async (_run, _tabId, token: string) => forgetResponses(token),

  // Actions
  click: (run, tabId, selector, options?: Options) =>
    actions.click(context(run, tabId, options), selector, options),
  fill: (run, tabId, selector, value, options?: Options) =>
    actions.fill(context(run, tabId, options), selector, String(value ?? ''), {
      force: options?.force,
      strict: options?.strict,
    }),
  press: (run, tabId, selector, key, options?: Options) =>
    actions.press(context(run, tabId, options), selector ?? undefined, key),
  type: (run, tabId, selector, text, options?: Options) =>
    actions.type(context(run, tabId, options), selector ?? undefined, String(text), options?.delay),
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
  insertText: (_run, tabId, text) => insertText(tabId, String(text)),
  pressKey: async (run, tabId, key) => {
    const since = navigation.mark();
    await pressKey(tabId, key);
    await navigation.settle(tabId, since, run.signal);
  },
  /** Send one raw mouse event, or a click, to a point the script chose. Nothing checks what it hits. */
  async mouse(_run, tabId, type: string, x: number, y: number, options: Options = {}) {
    await steady(tabId);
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
      modifiers: modifierMask(options.modifiers),
    });
  },

  // Reading
  /** Read a property of an element. Positions are read when the page has stopped moving. */
  read: async (run, tabId, selector, kind: ReadKind, name?: string, options?: Options) => {
    if (kind === 'box') await steady(tabId);
    const ctx = context(run, tabId, options);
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
  /** Evaluate in the page. Waits for the debugging bar, because the script may measure positions. */
  evaluate: async (run, tabId, source, isFunction, arg) => {
    await steady(tabId);
    return actions.evaluate(context(run, tabId), source, isFunction, arg);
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
    await steady(tabId);
    const token = crypto.randomUUID();
    const ctx = context(run, tabId, options);
    await runEngine(
      ctx,
      all ? 'markAll' : 'mark',
      { selector, token, strict: options?.strict },
      `evaluate on "${selector}"`,
    );
    const argument = arg === undefined ? 'undefined' : JSON.stringify(arg);
    return actions.evaluate(
      ctx,
      `(async () => {
        const found = ${markedElements(token)};
        if (!found.length && !${all}) throw new Error('The element is inside a cross-origin iframe, where evaluate is not available');
        return (${source})(${all ? 'found' : 'found[0]'}, ${argument});
      })()`,
      false,
      undefined,
    );
  },
  snapshot: (run, tabId, options?: SnapshotOptions & Options) =>
    takeSnapshot(context(run, tabId, options), options),
  async screenshot(run, tabId, options?: ScreenshotOptions & Options) {
    if (run.images.length >= 10)
      throw new ToolError('One script can attach at most 10 screenshots.');
    run.images.push(await takeScreenshot(context(run, tabId, options), options));
    return `[screenshot ${run.images.length} attached to the result]`;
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

  // Files and new pages
  setInputFiles: (run, tabId, selector, value: string | string[], options?: Options) =>
    files.setInputFiles(context(run, tabId, options), selector, [value ?? []].flat()),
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
  onDialog: async (run, _tabId, action: DialogPolicy['action'], text?: string) => {
    if (action !== 'accept' && action !== 'dismiss')
      throw new ToolError('onDialog needs "accept" or "dismiss"');
    run.dialogPolicy = { action, text };
  },
  dialogs: async (run) => run.dialogs,
  bringToFront: async (_run, tabId) => {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab) await chrome.windows.update(tab.windowId, { focused: true });
  },
  close: async (_run, tabId) => {
    await chrome.tabs.remove(tabId);
  },
  async setViewportSize(run, tabId, size: { width: number; height: number } | null) {
    const width = () => actions.evaluate(context(run, tabId), 'innerWidth', false, undefined);
    const before = await width();
    if (size) {
      await send(tabId, 'Emulation.setDeviceMetricsOverride', {
        width: size.width,
        height: size.height,
        deviceScaleFactor: 0,
        mobile: false,
      });
    } else await send(tabId, 'Emulation.clearDeviceMetricsOverride');
    // The page learns its new size a moment after the command returns. Restoring the size the
    // window already had changes nothing, hence the time limit.
    for (let i = 0; i < 25; i += 1) {
      const now = await width();
      if (size ? now === size.width : now !== before) return;
      await sleep(10, run.signal);
    }
  },

  // Tabs
  'tabs.list': async () =>
    (await chrome.tabs.query({})).map((tab) => ({ ...pageInfo(tab), active: tab.active })),
  async 'tabs.open'(run, _tabId, url: string, options?: Options) {
    const { tabId, note } = await openUrl(run.session, url, {
      newTab: options?.newTab,
      timeoutMs: options?.timeout,
    });
    if (note) run.notes.push(note);
    await run.useTab(tabId);
    rememberTab(run.session, tabId);
    return pageInfo(await requireTab(tabId));
  },
  async 'tabs.use'(run, _tabId, spec: TabSpec) {
    const { tab } = await resolveTab(run.session, spec ?? 'active');
    await run.useTab(tab.id);
    return pageInfo(tab);
  },
};

/**
 * Convert a URL glob to a regular expression. `*` stops at `/`, `**` does not.
 * @param glob Pattern; without wildcards it must match the whole address, or its path when it starts with `/`.
 */
export function globToRegex(glob: string): RegExp {
  const body = glob
    .replace(/[.+^${}()|[\]\\?]/g, '\\$&')
    .replace(/\*\*/g, '\0')
    .replace(/\*/g, '[^/]*')
    .replace(/\0/g, '.*');
  return glob.startsWith('/')
    ? new RegExp(`^[a-z][a-z\\d+.-]*://[^/]*${body}$`, 'i')
    : new RegExp(`^${body}/?$`, 'i');
}
