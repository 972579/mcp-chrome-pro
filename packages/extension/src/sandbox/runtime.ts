/**
 * Script runtime inside a sandboxed worker: a Playwright-style API whose methods are remote calls
 * to the extension. One worker serves one MCP session. Bundled into sandbox.html as text.
 */
import {
  escapeForTextSelector,
  getByAltTextSelector,
  getByLabelSelector,
  getByPlaceholderSelector,
  getByRoleSelector,
  getByTestIdSelector,
  getByTextSelector,
  getByTitleSelector,
  type ByRoleOptions,
} from '@mcp-chrome-pro/engine/locators';
import type { FrameData } from '../background/engine-client';
import type { FromSandbox, ToSandbox } from '../background/script-runner';
import type { PageInfo } from '../background/tabs';
import type { ResponseData } from '../background/traffic';
import { PAGE_EVENTS } from '../page-events';
import { urlMatcher, type UrlPattern } from '../url-pattern';
import { createExpect, type Subject } from './assertions';
import { styleRule } from './css-text';
import { encodeFile, fileText } from './file-text';
import { help } from './help';
import { LiveResponse, PageRequest, PageResponse, Route } from './network-objects';
import { explainUnsupported } from './unsupported';

type Timer = (handler: (...args: any[]) => void, ms?: number, ...args: unknown[]) => number;
declare const self: {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  setTimeout: Timer;
  setInterval: Timer;
};

type Options = Record<string, any>;
type TextMatch = string | RegExp;

const pending = new Map<
  number,
  { tabId: number; resolve: (value: any) => void; reject: (error: Error) => void }
>();
/** Latest known address of each tab, so that `page.url()` can answer at once. */
const urls = new Map<number, string>();

/** A function that waits for events from the extension. */
interface Listener {
  tabId: number;
  /** Event name; undefined for routes. */
  name?: string;
  /** What the script passed, to find the listener again. */
  key?: unknown;
  receive: (data: any) => unknown;
  /**
   * Time after which a question counts as undecided, when `receive` has finished without a
   * decision. Decisions may come later, for example from a timer.
   */
  graceMs: number;
}

/** Listeners of the current run, by id. */
const listeners = new Map<string, Listener>();
/** Ends the waits of the current run that no page call would end. */
const waits = new Set<(error: Error) => void>();
let lastCallId = 0;
let currentRun = 0;
/**
 * Whether a script runs now. What an earlier one left behind, such as a branch of `Promise.all` that
 * goes on after another one has failed, must not act in the name of the next script.
 */
let isRunning = false;
/** Timers of the current run. */
const timers = new Set<number>();
/** Set while a wait is being registered; later calls are held back until it is in place. */
let barrier: Promise<unknown> | undefined;

/**
 * Post a message to the sandbox page.
 * @param message Message without the session, which the receiver adds.
 */
function post(
  message:
    | Omit<Extract<FromSandbox, { type: 'call' }>, 'session'>
    | Omit<Extract<FromSandbox, { type: 'log' }>, 'session'>
    | Omit<Extract<FromSandbox, { type: 'done' }>, 'session'>,
): void {
  self.postMessage(message);
}

/** Calls that prepare a wait themselves, or that something else may be waiting for. */
const IMMEDIATE = new Set([
  'response.expect',
  'download.expect',
  'popup.expect',
  'events.on',
  'events.answer',
  'route.add',
  'route.fetch',
]);

/** Error of what a script was still waiting for when it ended. */
const ENDED = 'The script that started this has ended';

/** Make the timers of scripts end with them. Between two scripts none can be started. */
function boundTimers(): void {
  for (const [name, repeats] of [
    ['setTimeout', false],
    ['setInterval', true],
  ] as const) {
    const start = self[name].bind(self);
    self[name] = (handler, ms, ...args) => {
      if (!isRunning) return 0;
      const id = start(() => {
        if (!repeats) timers.delete(id);
        handler(...args);
      }, ms);
      timers.add(id);
      return id;
    };
  }
}

/**
 * End what the script has left behind: its timers, and what waits for the page or for an event. A
 * call that is under way still ends in the page, but nothing follows from it.
 */
function endRun(): void {
  isRunning = false;
  barrier = undefined;
  listeners.clear();
  // Stops intervals as well.
  timers.forEach((id) => clearTimeout(id));
  timers.clear();
  const calls = [...pending.values()];
  pending.clear();
  // A later script may wait for one of these, because `state` can keep a promise.
  [...waits].forEach((fail) => fail(new Error(ENDED)));
  calls.forEach(({ reject }) => reject(new Error(ENDED)));
}

/**
 * Call a page method in the extension.
 * @param tabId Target tab.
 * @param method Method name.
 * @param args JSON-serializable arguments.
 * @returns The method's result; rejects with its error message. Never settles when no script runs:
 *   an error could make leftovers try again without end.
 */
function call<T = any>(tabId: number, method: string, ...args: unknown[]): Promise<T> {
  if (!isRunning) return new Promise(() => undefined);
  const id = ++lastCallId;
  // Captured here so the error points at the script line that made the call.
  const error = new Error();
  return new Promise((resolve, reject) => {
    pending.set(id, {
      tabId,
      resolve,
      reject: (cause) => {
        error.message = cause.message;
        reject(error);
      },
    });
    const message = {
      type: 'call' as const,
      runId: currentRun,
      id,
      tabId,
      method,
      args: args.map((arg) => arg ?? null),
    };
    if (barrier && !IMMEDIATE.has(method)) void barrier.then(() => post(message));
    else post(message);
  });
}

/**
 * Hold back all later calls until a wait is in place.
 * @param registration Settles when the wait was registered, or could not be.
 */
function holdBackUntil(registration: Promise<unknown>): void {
  // An earlier wait may not be in place yet, either.
  const settled = Promise.allSettled([barrier, registration]);
  barrier = settled;
  void settled.then(() => {
    if (barrier === settled) barrier = undefined;
  });
}

let lastListenerId = 0;

/**
 * Register a listener for events of the current run.
 * @param listener The listener.
 * @returns Its id, which the extension sends with every event.
 */
function listenFor(listener: Listener): string {
  const id = `l${++lastListenerId}`;
  listeners.set(id, listener);
  return id;
}

/**
 * Give an event to its listener. When the extension asks a question that the listener leaves
 * open, it is told so, because the page stands still until then.
 * @param id Listener id.
 * @param data Event data; `question` is set when a decision is wanted.
 */
async function dispatch(id: string, data: any): Promise<void> {
  const listener = listeners.get(id);
  const question = data?.question as string | undefined;
  try {
    await listener?.receive(data);
  } catch (error) {
    const text = `Error in the listener for "${listener?.name ?? 'route'}": ${describe(error)}`;
    post({ type: 'log', runId: currentRun, text });
  }
  if (question === undefined) return;
  const tabId = listener?.tabId ?? 0;
  const runId = currentRun;
  setTimeout(() => {
    if (runId === currentRun) call(tabId, 'events.answer', question, null).catch(() => undefined);
  }, listener?.graceMs ?? 0);
}

/**
 * Wait inside the worker, for something that is not a page call.
 * @param start Starts waiting; receives the functions that end it and returns one that cleans up.
 * @returns The value; rejects when the script is stopped.
 */
function wait<T>(
  start: (resolve: (value: T) => void, reject: (error: Error) => void) => () => void,
): Promise<T> {
  // Captured here so the error points at the script line that waits.
  const origin = new Error();
  return new Promise<T>((resolve, reject) => {
    const finish = () => {
      waits.delete(fail);
      cleanUp();
    };
    const fail = (error: Error) => {
      finish();
      origin.message = error.message;
      reject(origin);
    };
    waits.add(fail);
    const cleanUp = start((value) => {
      finish();
      resolve(value);
    }, fail);
  });
}

/**
 * Pause between tries.
 * @param ms Milliseconds.
 */
const pause = (ms: number) =>
  wait<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    return () => clearTimeout(timer);
  });

/** What scripts pass to say which addresses they mean. */
type UrlMatch<T> = string | RegExp | ((value: T) => unknown);

/**
 * Describe an address pattern for the extension.
 * @param match Text, glob or regular expression; undefined and functions match every address.
 */
function toPattern(match: unknown): UrlPattern | undefined {
  if (match instanceof RegExp) return { regex: match.source, flags: match.flags };
  return typeof match === 'string' ? { text: match } : undefined;
}

/** Finds elements when it is used, like Playwright's Locator. */
class Locator {
  constructor(
    readonly _page: Page,
    readonly _selector: string,
  ) {}

  /** Create a locator for `selector` inside this one. */
  locator(selector: string | Locator, options?: Options): Locator {
    const inner = typeof selector === 'string' ? selector : selector._selector;
    return new Locator(this._page, `${this._selector} >> ${inner}`)._filter(options);
  }
  /** Narrow the matches by text or by a nested locator. */
  filter(options?: Options): Locator {
    return this._filter(options);
  }
  _filter(options: Options = {}): Locator {
    let selector = this._selector;
    if (options.hasText !== undefined)
      selector += ` >> internal:has-text=${escapeForTextSelector(options.hasText, false)}`;
    if (options.hasNotText !== undefined)
      selector += ` >> internal:has-not-text=${escapeForTextSelector(options.hasNotText, false)}`;
    if (options.has) selector += ` >> internal:has=${JSON.stringify(options.has._selector)}`;
    if (options.hasNot)
      selector += ` >> internal:has-not=${JSON.stringify(options.hasNot._selector)}`;
    if (options.visible !== undefined) selector += ` >> visible=${options.visible}`;
    return new Locator(this._page, selector);
  }
  and(other: Locator): Locator {
    return new Locator(
      this._page,
      `${this._selector} >> internal:and=${JSON.stringify(other._selector)}`,
    );
  }
  or(other: Locator): Locator {
    return new Locator(
      this._page,
      `${this._selector} >> internal:or=${JSON.stringify(other._selector)}`,
    );
  }
  first(): Locator {
    return this.nth(0);
  }
  last(): Locator {
    return this.nth(-1);
  }
  nth(index: number): Locator {
    return new Locator(this._page, `${this._selector} >> nth=${index}`);
  }
  getByRole(role: string, options?: ByRoleOptions): Locator {
    return this.locator(getByRoleSelector(role, options));
  }
  getByText(text: TextMatch, options?: Options): Locator {
    return this.locator(getByTextSelector(text, options));
  }
  getByLabel(text: TextMatch, options?: Options): Locator {
    return this.locator(getByLabelSelector(text, options));
  }
  getByPlaceholder(text: TextMatch, options?: Options): Locator {
    return this.locator(getByPlaceholderSelector(text, options));
  }
  getByAltText(text: TextMatch, options?: Options): Locator {
    return this.locator(getByAltTextSelector(text, options));
  }
  getByTitle(text: TextMatch, options?: Options): Locator {
    return this.locator(getByTitleSelector(text, options));
  }
  getByTestId(id: TextMatch): Locator {
    return this.locator(getByTestIdSelector('data-testid', id));
  }
  /** Continue inside the iframe this locator points at. */
  contentFrame(): FrameLocator {
    return new FrameLocator(this._page, this._selector);
  }
  frameLocator(selector: string): FrameLocator {
    return new FrameLocator(this._page, `${this._selector} >> ${selector}`);
  }

  _call<T = any>(method: string, ...args: unknown[]): Promise<T> {
    return call<T>(this._page._id, method, this._selector, ...args);
  }
  _read<T>(kind: string, name?: string, options?: Options): Promise<T> {
    return this._call<T>('read', kind, name, options);
  }

  click(options?: Options) {
    return this._call('click', options);
  }
  dblclick(options?: Options) {
    return this._call('click', { ...options, clickCount: 2 });
  }
  fill(value: string, options?: Options) {
    return this._call('fill', value, options);
  }
  clear(options?: Options) {
    return this._call('fill', '', options);
  }
  press(key: string, options?: Options) {
    return this._call('press', key, options);
  }
  pressSequentially(text: string, options?: Options) {
    return this._call('type', text, options);
  }
  type(text: string, options?: Options) {
    return this._call('type', text, options);
  }
  check(options?: Options) {
    return this._call('setChecked', true, options);
  }
  uncheck(options?: Options) {
    return this._call('setChecked', false, options);
  }
  setChecked(checked: boolean, options?: Options) {
    return this._call('setChecked', checked, options);
  }
  selectOption(values: unknown, options?: Options): Promise<string[]> {
    return this._call('selectOption', values, options);
  }
  setInputFiles(files: string | string[], options?: Options) {
    return this._call('setInputFiles', files, options);
  }
  hover(options?: Options) {
    return this._call('hover', options);
  }
  focus(options?: Options) {
    return this._call('focus', options);
  }
  dragTo(target: Locator, options?: Options) {
    return this._call('drag', target._selector, options);
  }
  scrollIntoViewIfNeeded(options?: Options) {
    return this._call('scroll', options);
  }
  selectText(options?: Options) {
    return this._call('selectText', options);
  }
  blur() {
    return this.evaluate('(element) => element.blur()');
  }
  dispatchEvent(type: string, init?: object, options?: Options) {
    return this._call('dispatchEvent', type, init, options);
  }
  screenshot(options?: Options): Promise<string> {
    return this._page.screenshot({ ...options, selector: this._selector });
  }
  snapshot(options?: Options): Promise<string> {
    return this._page.snapshot({ ...options, selector: this._selector });
  }
  ariaSnapshot(options?: Options): Promise<string> {
    return this.snapshot(options);
  }
  markdown(options?: Options): Promise<string> {
    return this._page.markdown({ ...options, selector: this._selector });
  }

  /** Explain why the element looks the way it does. */
  inspect(options?: Options) {
    return this._call('inspect', options);
  }
  textContent(options?: Options) {
    return this._read<string | null>('textContent', undefined, options);
  }
  innerText(options?: Options) {
    return this._read<string>('innerText', undefined, options);
  }
  innerHTML(options?: Options) {
    return this._read<string>('innerHTML', undefined, options);
  }
  inputValue(options?: Options) {
    return this._read<string>('inputValue', undefined, options);
  }
  getAttribute(name: string, options?: Options) {
    return this._read<string | null>('attribute', name, options);
  }
  boundingBox(options?: Options) {
    return this._read<object>('box', undefined, options);
  }
  isVisible() {
    return this._read<boolean>('visible');
  }
  isHidden() {
    return this._read<boolean>('hidden');
  }
  isEnabled(options?: Options) {
    return this._read<boolean>('enabled', undefined, options);
  }
  isDisabled(options?: Options) {
    return this._read<boolean>('disabled', undefined, options);
  }
  isEditable(options?: Options) {
    return this._read<boolean>('editable', undefined, options);
  }
  isChecked(options?: Options) {
    return this._read<boolean>('checked', undefined, options);
  }
  count() {
    return this._read<number>('count');
  }
  allTextContents() {
    return this._read<string[]>('allTextContents');
  }
  allInnerTexts() {
    return this._read<string[]>('allInnerTexts');
  }
  /** One locator per current match. */
  async all(): Promise<Locator[]> {
    return Array.from({ length: await this.count() }, (_, i) => this.nth(i));
  }
  waitFor(options: Options = {}) {
    return this._call('waitFor', options.state, options);
  }
  evaluate(fn: Function | string, arg?: unknown, options?: Options) {
    return this._call('evaluateOn', toFunction(fn), arg, false, options);
  }
  evaluateAll(fn: Function | string, arg?: unknown) {
    return this._call('evaluateOn', toFunction(fn), arg, true);
  }
  toString() {
    return `Locator(${this._selector})`;
  }
}

/** Entry point into an iframe; its locators search inside the frame. */
class FrameLocator {
  constructor(
    readonly _page: Page,
    readonly _selector: string,
  ) {}
  locator(selector: string | Locator, options?: Options): Locator {
    const inner = typeof selector === 'string' ? selector : selector._selector;
    return new Locator(
      this._page,
      `${this._selector} >> internal:control=enter-frame >> ${inner}`,
    )._filter(options);
  }
  frameLocator(selector: string): FrameLocator {
    return new FrameLocator(
      this._page,
      `${this._selector} >> internal:control=enter-frame >> ${selector}`,
    );
  }
  first(): FrameLocator {
    return new FrameLocator(this._page, `${this._selector} >> nth=0`);
  }
  nth(index: number): FrameLocator {
    return new FrameLocator(this._page, `${this._selector} >> nth=${index}`);
  }
  owner(): Locator {
    return new Locator(this._page, this._selector);
  }
  getByRole(role: string, options?: ByRoleOptions) {
    return this.locator(getByRoleSelector(role, options));
  }
  getByText(text: TextMatch, options?: Options) {
    return this.locator(getByTextSelector(text, options));
  }
  getByLabel(text: TextMatch, options?: Options) {
    return this.locator(getByLabelSelector(text, options));
  }
  getByPlaceholder(text: TextMatch, options?: Options) {
    return this.locator(getByPlaceholderSelector(text, options));
  }
  getByAltText(text: TextMatch, options?: Options) {
    return this.locator(getByAltTextSelector(text, options));
  }
  getByTitle(text: TextMatch, options?: Options) {
    return this.locator(getByTitleSelector(text, options));
  }
  getByTestId(id: TextMatch) {
    return this.locator(getByTestIdSelector('data-testid', id));
  }
}

/**
 * Source of a function given to evaluate.
 * @param fn Function, or its source text.
 */
function toFunction(fn: Function | string): string {
  const source = String(fn);
  // Method shorthand (`foo() {}`) is not an expression on its own.
  return typeof fn === 'function' &&
    /^(async\s+)?[\w$]+\s*\(/.test(source) &&
    !/^(async\s+)?function\b|^async\s*\(/.test(source)
    ? source.replace(/^(async\s+)?/, '$1function ')
    : source;
}

/** An iframe that was found by its address or name. */
class Frame extends FrameLocator {
  constructor(
    page: Page,
    readonly _data: FrameData,
  ) {
    super(page, _data.selector);
  }
  url(): string {
    return this._data.url;
  }
  name(): string {
    return this._data.name;
  }
  /** Run a function in the iframe, also when it shows another site. */
  evaluate(fn: Function | string, arg?: unknown): Promise<any> {
    const source =
      typeof fn === 'function' || isFunctionText(fn) ? toFunction(fn) : `() => (${fn})`;
    return call(this._page._id, 'evaluateInFrame', this._selector, source, arg);
  }
  content(): Promise<string> {
    return this.evaluate('document.documentElement.outerHTML');
  }
  waitForSelector(selector: string, options?: Options) {
    return this.locator(selector).first().waitFor(options);
  }
  click(selector: string, options?: Options) {
    return this.locator(selector).click(options);
  }
  fill(selector: string, value: string, options?: Options) {
    return this.locator(selector).fill(value, options);
  }
  textContent(selector: string, options?: Options) {
    return this.locator(selector).textContent(options);
  }
  toJSON(): object {
    return { url: this.url(), name: this.name() };
  }
}

/** A dialog that waits for an answer. */
class Dialog {
  /**
   * @param _data Kind, message and default text.
   * @param _decide Sends the answer; later ones are ignored.
   */
  constructor(
    readonly _data: { type: string; message: string; defaultValue: string },
    readonly _decide: (decision: object) => Promise<void>,
  ) {}
  type(): string {
    return this._data.type;
  }
  message(): string {
    return this._data.message;
  }
  defaultValue(): string {
    return this._data.defaultValue;
  }
  accept(text?: string): Promise<void> {
    return this._decide({ action: 'accept', text });
  }
  dismiss(): Promise<void> {
    return this._decide({ action: 'dismiss' });
  }
  toJSON(): object {
    return this._data;
  }
}

/** A message the page wrote to the console. */
class ConsoleMessage {
  constructor(readonly _data: { type: string; text: string; source?: string }) {}
  type(): string {
    return this._data.type;
  }
  text(): string {
    return this._data.text;
  }
  location(): { url: string; lineNumber: number } {
    const [, url, line] = /^(.*):(\d+)$/.exec(this._data.source ?? '') ?? [];
    return { url: url ?? '', lineNumber: line ? Number(line) - 1 : 0 };
  }
  toJSON(): object {
    return this._data;
  }
}

/** A finished download, with the methods of Playwright's Download. */
class Download {
  constructor(readonly _data: { path: string; url: string; size: number }) {}
  async path(): Promise<string> {
    return this._data.path;
  }
  url(): string {
    return this._data.url;
  }
  suggestedFilename(): string {
    return this._data.path.split(/[\\/]/).at(-1)!;
  }
  async failure(): Promise<null> {
    return null;
  }
  async saveAs(): Promise<never> {
    throw new Error(`download.saveAs is not available here. The file is ${this._data.path}`);
  }
  toJSON(): object {
    return this._data;
  }
}

/** How long a page may stand still because a script has not decided about a dialog or request. */
const DIALOG_GRACE_MS = 5000;
const ROUTE_GRACE_MS = 10_000;

/** How long `waitForResponse` waits for a request after its action; for the answer it waits longer. */
const RESPONSE_TIMEOUT_MS = 20_000;

/** Whether a text given to evaluate is a function rather than an expression. */
const isFunctionText = (text: string) =>
  /^\s*(async\s*)?(\([^)]*\)|[\w$]+)\s*=>|^\s*(async\s+)?function\b/.test(text);

/** One browser tab. */
class Page {
  _id: number;
  readonly mouse: Record<string, Function>;
  readonly keyboard: Record<string, Function>;
  readonly network: Record<string, Function>;
  readonly trace: Record<string, Function>;
  readonly gif: Record<string, Function>;
  readonly css: Record<string, Function>;
  readonly visual: Record<string, Function>;

  constructor(info: PageInfo) {
    this._id = info.id;
    urls.set(info.id, info.url);
    const position = { x: 0, y: 0, pressed: false };
    this.mouse = {
      move: async (x: number, y: number) => {
        Object.assign(position, { x, y });
        await this._call('mouse', 'mouseMoved', x, y, { pressed: position.pressed });
      },
      down: async (options?: Options) => {
        position.pressed = true;
        await this._call('mouse', 'mousePressed', position.x, position.y, options);
      },
      up: async (options?: Options) => {
        position.pressed = false;
        await this._call('mouse', 'mouseReleased', position.x, position.y, options);
      },
      click: (x: number, y: number, options?: Options) => {
        Object.assign(position, { x, y });
        return this._call('mouse', 'click', x, y, options);
      },
      dblclick: (x: number, y: number, options?: Options) =>
        this._call('mouse', 'click', x, y, { ...options, clickCount: 2 }),
      wheel: (deltaX: number, deltaY: number) =>
        this._call('mouse', 'wheel', position.x || 100, position.y || 100, { deltaX, deltaY }),
    };
    this.keyboard = {
      press: (key: string) => this._call('pressKey', key),
      down: (key: string) => this._call('keyDown', key),
      up: (key: string) => this._call('keyUp', key),
      type: (text: string, options?: Options) => this._call('type', null, text, options),
      insertText: (text: string) => this._call('insertText', text),
    };
    this.network = {
      start: (o?: Options) => this._call('network.start', o),
      stop: (o?: Options) => this._call('network.stop', o),
    };
    this.trace = {
      start: (o?: Options) => this._call('trace.start', o),
      stop: (o?: Options) => this._call('trace.stop', o),
      analyze: (path: string, insight?: string) => this._call('trace.analyze', path, insight),
    };
    this.css = {
      /** Takes a selector with styles, or whole CSS; the options come last. */
      preview: (first: string, second?: Options, third?: Options) => {
        const isRule = /[{]/.test(first);
        if (!isRule && !second) throw new Error('css.preview needs a selector and styles, or CSS');
        const text = isRule ? first : styleRule(first, second!);
        return this._call('css.preview', text, isRule ? second : third);
      },
      reset: (id?: string | Options, options?: Options) =>
        typeof id === 'object' && id
          ? this._call('css.reset', undefined, id)
          : this._call('css.reset', id, options),
      undo: () => this._call('css.undo'),
      /** Takes selectors, or locators of any page. */
      compare: (a: string | Locator, b: string | Locator, options?: Options) => {
        const [one, two] = [a, b].map((element) => {
          const locator = typeof element === 'string' ? this.locator(element) : element;
          if (!(locator instanceof Locator))
            throw new Error('css.compare needs two selectors or locators');
          return { tabId: locator._page._id, selector: locator._selector };
        });
        return this._call('css.compare', one, two, options);
      },
      /** `variants(selector, {name: styles})` or `variants({name: css})`; shows all in one picture. */
      variants: (first: string | Options, second?: Options, third?: Options) => {
        if (typeof first !== 'string') return this._call('css.variants', first, second);
        const rules = Object.entries(second ?? {}).map(([name, styles]) => [
          name,
          typeof styles === 'string' ? styles : styleRule(first, styles),
        ]);
        // States and parts of elements are not for looking elements up.
        const selector = first.replace(
          /::[\w-]+|:(?:hover|active|focus(?:-visible|-within)?)\b/g,
          '',
        );
        return this._call('css.variants', Object.fromEntries(rules), { selector, ...third });
      },
      export: (options?: Options) => this._call('css.export', options),
      verify: () => this._call('css.verify'),
    };
    this.visual = {
      mark: (name = 'before', o?: Options) => this._call('visual.mark', name, o),
      diff: (name = 'before', o?: Options) => this._call('visual.diff', name, o),
    };
    this.gif = {
      start: (o?: Options) => this._call('gif.start', o),
      stop: (o?: Options) => this._call('gif.stop', o),
    };
  }

  _call<T = any>(method: string, ...args: unknown[]): Promise<T> {
    return call<T>(this._id, method, ...args);
  }
  async _navigate(method: string, ...args: unknown[]): Promise<void> {
    const info = await this._call<PageInfo>(method, ...args);
    urls.set(this._id, info.url);
  }

  get id() {
    return this._id;
  }
  /**
   * Address after the last step of the script. A page that navigates by itself later is noticed
   * with the next step; `await page.info()` asks for the address of this moment.
   */
  url(): string {
    return urls.get(this._id) ?? '';
  }
  async info(): Promise<PageInfo> {
    const info = await this._call<PageInfo>('info');
    urls.set(this._id, info.url);
    return info;
  }
  async title(): Promise<string> {
    return (await this.info()).title;
  }

  goto(url: string, options?: Options) {
    return this._navigate('goto', url, options);
  }
  reload(options?: Options) {
    return this._navigate('reload', options);
  }
  goBack(options?: Options) {
    return this._navigate('goBack', options);
  }
  goForward(options?: Options) {
    return this._navigate('goForward', options);
  }
  waitForLoadState(state?: string, options?: Options) {
    return this._navigate('waitForLoadState', state ?? 'load', options);
  }
  waitForURL(pattern: string | RegExp, options?: Options) {
    const value =
      pattern instanceof RegExp
        ? { regex: pattern.source, flags: pattern.flags }
        : { glob: pattern };
    return this._navigate('waitForURL', value, options);
  }
  waitForTimeout(ms: number) {
    return this._call('sleep', ms, true);
  }
  /**
   * Wait for a response whose address contains a text, matches a glob or regular expression, or
   * satisfies a predicate. Watching starts when this is called, before any later step, and ends
   * with the first match or error; an action can also be passed in. With a predicate only the failure
   * of a request that it accepts is an error: others on the page may fail at any time.
   * @param match Part of the address, glob, regular expression or predicate.
   * @param actionOrOptions Step that causes the request, or the options.
   * @param maybeOptions Options when an action is given; `timeout` in milliseconds. Without it, a
   *   request that has been sent in time is waited for as long as the script may run.
   * @returns The first matching response; rejects when the action fails or nothing matches in time.
   */
  waitForResponse(
    match?: UrlMatch<PageResponse>,
    actionOrOptions?: (() => unknown) | Options,
    maybeOptions?: Options,
  ): Promise<PageResponse> {
    const action = typeof actionOrOptions === 'function' ? actionOrOptions : undefined;
    const options = action ? maybeOptions : ((actionOrOptions as Options) ?? maybeOptions);
    const token = this._call<string>('response.expect', toPattern(match));
    holdBackUntil(token);
    const result = (async () => {
      const id = await token;
      try {
        await action?.();
        // One limit for all responses, however many the predicate turns down.
        const timeout = options?.timeout ?? RESPONSE_TIMEOUT_MS;
        const isJudged = typeof match === 'function';
        const isPatient = options?.timeout === undefined;
        const limits = { timeout, until: Date.now() + timeout, isJudged, isPatient };
        for (let index = 0; ; index += 1) {
          const data = await this._call<ResponseData>('response.wait', id, index, limits);
          const response = new PageResponse(data);
          if (typeof match !== 'function') return response;
          const left = Math.max(limits.until - Date.now(), isPatient ? timeout : 0);
          const late = pause(left).then(() => 'late' as const);
          // There is no data in what has failed, so a predicate that looks at it may throw.
          const judge = async () => match(response);
          const verdict = data.failure ? judge().catch(() => false) : match(response);
          const isMatch = await Promise.race([verdict, late]);
          if (isMatch === 'late')
            throw new Error(
              `waitForResponse: the predicate did not decide about ${response.url()} within ${timeout}ms`,
            );
          if (isMatch && data.failure) throw new Error(`waitForResponse: ${data.failure}`);
          if (isMatch) return response;
        }
      } finally {
        // Not awaited, because the script need not wait for it. The end of the run cleans up, too.
        this._call('response.forget', id).catch(() => undefined);
      }
    })();
    // The script may fail before it awaits this; that must not surface as a second error.
    result.catch(() => undefined);
    return result;
  }
  /**
   * Wait for a request, like `waitForResponse` does for its answer.
   * @param match Part of the address, glob, regular expression or predicate.
   * @param actionOrOptions Step that causes the request, or the options.
   * @param maybeOptions Options when an action is given; `timeout` in milliseconds.
   * @returns The first matching request.
   */
  waitForRequest(
    match?: UrlMatch<PageRequest>,
    actionOrOptions?: (() => unknown) | Options,
    maybeOptions?: Options,
  ): Promise<PageRequest> {
    const action = typeof actionOrOptions === 'function' ? actionOrOptions : undefined;
    const options = action ? maybeOptions : (actionOrOptions as Options | undefined);
    const matches = urlMatcher(toPattern(match));
    const predicate = (request: PageRequest) =>
      typeof match === 'function' ? match(request) : matches(request.url());
    const result = this._nextEvent<PageRequest>('request', { ...options, predicate });
    // The script may fail before it awaits this; that must not surface as a second error.
    result.catch(() => undefined);
    return action ? Promise.all([result, action()]).then(([request]) => request) : result;
  }

  /**
   * Turn event data into the object Playwright's listeners get.
   * @param name Event name.
   * @param data Data from the extension.
   */
  _eventObject(name: string, data: any): unknown {
    switch (name) {
      case 'response':
        return new LiveResponse(data, () => this._call('response.body', data.key));
      case 'console':
        return new ConsoleMessage(data);
      case 'pageerror': {
        const [, type, message] = /^(\w*Error): ([^\n]*)/.exec(data.text) ?? [];
        return Object.assign(new Error(message ?? data.text), {
          name: type ?? 'Error',
          stack: data.text,
        });
      }
      case 'dialog':
        return new Dialog(data, (decision) => this._call('events.answer', data.question, decision));
      case 'popup':
        return new Page(data);
      default:
        return new PageRequest(data.request, data.failure);
    }
  }

  /**
   * Listen to an event from now on. Later steps are held back until nothing can be missed.
   * @param name Event name.
   * @param receive Gets the event object.
   * @param key Function to find the listener with.
   * @param graceMs See `Listener`.
   * @returns Listener id.
   */
  _listen(
    name: string,
    receive: (event: any) => unknown,
    key: unknown = receive,
    graceMs = 0,
  ): string {
    if (!PAGE_EVENTS.includes(name))
      throw new Error(
        `The event "${name}" is not available. Use one of: ${PAGE_EVENTS.join(', ')}. For downloads use page.waitForDownload(fn), for loading page.waitForLoadState().`,
      );
    const id = listenFor({
      tabId: this._id,
      name,
      key,
      graceMs,
      receive: (data) => receive(this._eventObject(name, data)),
    });
    const registration = this._call('events.on', id, name);
    holdBackUntil(registration);
    registration.catch((error) => {
      listeners.delete(id);
      post({ type: 'log', runId: currentRun, text: `page.on("${name}") failed: ${error.message}` });
    });
    return id;
  }

  /**
   * Stop listening.
   * @param id Listener id.
   */
  _unlisten(id: string): void {
    if (listeners.delete(id)) this._call('events.off', id).catch(() => undefined);
  }

  /**
   * Wait for the next event that satisfies a predicate.
   * @param name Event name.
   * @param options `predicate`, and `timeout` in milliseconds.
   */
  _nextEvent<T>(name: string, options: Options = {}): Promise<T> {
    const { predicate, timeout = 20_000 } = options;
    return wait<T>((resolve, reject) => {
      const receive = async (event: T) => {
        if (!predicate || (await predicate(event))) resolve(event);
      };
      const id = this._listen(name, receive, receive, DIALOG_GRACE_MS);
      const timer = setTimeout(() => {
        reject(new Error(`waitForEvent("${name}"): no such event within ${timeout}ms`));
      }, timeout);
      return () => {
        clearTimeout(timer);
        this._unlisten(id);
      };
    });
  }

  /**
   * Call a function for every event of a kind until the script ends.
   * @param name One of PAGE_EVENTS.
   * @param listener Receives Playwright's object for the event.
   */
  on(name: string, listener: (event: any) => unknown): this {
    this._listen(name, listener);
    return this;
  }
  addListener(name: string, listener: (event: any) => unknown): this {
    return this.on(name, listener);
  }
  /** Like `on`, for the first event only. */
  once(name: string, listener: (event: any) => unknown): this {
    const id = this._listen(
      name,
      (event) => {
        this._unlisten(id);
        return listener(event);
      },
      listener,
    );
    return this;
  }
  /** Stop calling a function, or all functions of an event when none is given. */
  off(name: string, listener?: (event: any) => unknown): this {
    for (const [id, entry] of [...listeners])
      if (entry.tabId === this._id && entry.name === name && (!listener || entry.key === listener))
        this._unlisten(id);
    return this;
  }
  removeListener(name: string, listener: (event: any) => unknown): this {
    return this.off(name, listener);
  }
  removeAllListeners(name?: string): this {
    (name === undefined ? PAGE_EVENTS : [name]).forEach((event) => this.off(event));
    return this;
  }
  /**
   * Wait for an event. Watching starts at once, so the step that causes it can come afterwards.
   * @param name One of PAGE_EVENTS, or `download`.
   * @param optionsOrPredicate `timeout` and `predicate`, or the predicate alone.
   */
  waitForEvent(
    name: string,
    optionsOrPredicate?: Options | ((event: any) => unknown),
  ): Promise<any> {
    const options: Options =
      typeof optionsOrPredicate === 'function'
        ? { predicate: optionsOrPredicate }
        : (optionsOrPredicate ?? {});
    let result: Promise<unknown>;
    if (name === 'popup') result = this.waitForPopup(undefined, options);
    else if (name === 'download')
      result = this.waitForDownload(undefined, options).then((data) => new Download(data));
    else result = this._nextEvent(name, options);
    result.catch(() => undefined);
    return result;
  }

  /**
   * Decide about requests before they are sent, until the script ends. A later route comes first.
   * @param match Part of the address, glob, regular expression, or predicate that gets a URL.
   * @param handler Receives the route and its request; it must call one of the route's methods.
   */
  route(
    match: UrlMatch<URL>,
    handler: (route: Route, request: PageRequest) => unknown,
  ): Promise<void> {
    const receive = (data: any) => {
      const request = new PageRequest(data.request);
      const route = new Route(request, {
        decide: (decision) => this._call('events.answer', data.question, decision),
        fetch: (overrides) => this._call('route.fetch', data.question, overrides),
      });
      if (typeof match === 'function' && !match(new URL(request.url()))) return route.fallback();
      return handler(route, request);
    };
    const id = listenFor({
      tabId: this._id,
      key: [String(match), handler],
      receive,
      graceMs: ROUTE_GRACE_MS,
    });
    const registration = this._call<void>('route.add', id, toPattern(match));
    holdBackUntil(registration);
    return registration;
  }
  /** Remove the routes for an address pattern, or only the one with a certain handler. */
  async unroute(match: UrlMatch<URL>, handler?: Function): Promise<void> {
    await this._removeRoutes(
      ([text, fn]) => text === String(match) && (!handler || fn === handler),
    );
  }
  /** Remove all routes of this page. */
  async unrouteAll(): Promise<void> {
    await this._removeRoutes(() => true);
  }
  /**
   * Remove routes.
   * @param selects Chooses them by address pattern and handler.
   */
  async _removeRoutes(selects: (key: [string, Function]) => boolean): Promise<void> {
    const ids = [...listeners]
      .filter(([, { tabId, name, key }]) => {
        return tabId === this._id && name === undefined && selects(key as [string, Function]);
      })
      .map(([id]) => id);
    await this._call('route.remove', ids);
    ids.forEach((id) => listeners.delete(id));
  }

  waitForSelector(selector: string, options?: Options) {
    return this.locator(selector).first().waitFor(options);
  }
  async waitForFunction(fn: Function | string, arg?: unknown, options?: Options): Promise<unknown> {
    const deadline = Date.now() + (options?.timeout ?? 5000);
    for (;;) {
      const value = await this.evaluate(fn, arg);
      if (value) return value;
      if (Date.now() > deadline)
        throw new Error('waitForFunction: the condition did not become true in time');
      await this._call('sleep', 20);
    }
  }

  locator(selector: string, options?: Options): Locator {
    return new Locator(this, selector)._filter(options);
  }
  frameLocator(selector: string): FrameLocator {
    return new FrameLocator(this, selector);
  }
  /** The page itself and its iframes, nested ones included. Unlike in Playwright, a promise. */
  async frames(): Promise<(Page | Frame)[]> {
    const frames = await this._call<FrameData[]>('frames');
    return [this, ...frames.map((data) => new Frame(this, data))];
  }
  /**
   * Find an iframe. Unlike in Playwright, a promise.
   * @param which Its name, or `name` or `url`; `url` is a part of the address, glob or RegExp.
   * @returns The frame, or null when there is none.
   */
  async frame(which: string | { name?: string; url?: string | RegExp }): Promise<Frame | null> {
    const { name, url } = typeof which === 'string' ? { name: which, url: undefined } : which;
    const matches = urlMatcher(toPattern(url));
    const frames = (await this.frames()).filter((frame) => frame instanceof Frame);
    return (
      frames.find((f) => (name === undefined || f.name() === name) && matches(f.url())) ?? null
    );
  }
  mainFrame(): Page {
    return this;
  }
  name(): string {
    return '';
  }
  getByRole(role: string, options?: ByRoleOptions) {
    return this.locator(getByRoleSelector(role, options));
  }
  getByText(text: TextMatch, options?: Options) {
    return this.locator(getByTextSelector(text, options));
  }
  getByLabel(text: TextMatch, options?: Options) {
    return this.locator(getByLabelSelector(text, options));
  }
  getByPlaceholder(text: TextMatch, options?: Options) {
    return this.locator(getByPlaceholderSelector(text, options));
  }
  getByAltText(text: TextMatch, options?: Options) {
    return this.locator(getByAltTextSelector(text, options));
  }
  getByTitle(text: TextMatch, options?: Options) {
    return this.locator(getByTitleSelector(text, options));
  }
  getByTestId(id: TextMatch) {
    return this.locator(getByTestIdSelector('data-testid', id));
  }

  click(selector: string, options?: Options) {
    return this.locator(selector).click(options);
  }
  dblclick(selector: string, options?: Options) {
    return this.locator(selector).dblclick(options);
  }
  fill(selector: string, value: string, options?: Options) {
    return this.locator(selector).fill(value, options);
  }
  press(selector: string, key: string, options?: Options) {
    return this.locator(selector).press(key, options);
  }
  type(selector: string, text: string, options?: Options) {
    return this.locator(selector).pressSequentially(text, options);
  }
  check(selector: string, options?: Options) {
    return this.locator(selector).check(options);
  }
  uncheck(selector: string, options?: Options) {
    return this.locator(selector).uncheck(options);
  }
  selectOption(selector: string, values: unknown, options?: Options) {
    return this.locator(selector).selectOption(values, options);
  }
  setInputFiles(selector: string, files: string | string[], options?: Options) {
    return this.locator(selector).setInputFiles(files, options);
  }
  hover(selector: string, options?: Options) {
    return this.locator(selector).hover(options);
  }
  focus(selector: string, options?: Options) {
    return this.locator(selector).focus(options);
  }
  dragAndDrop(from: string, to: string, options?: Options) {
    return this.locator(from).dragTo(this.locator(to), options);
  }
  textContent(selector: string, options?: Options) {
    return this.locator(selector).textContent(options);
  }
  innerText(selector: string, options?: Options) {
    return this.locator(selector).innerText(options);
  }
  getAttribute(selector: string, name: string, options?: Options) {
    return this.locator(selector).getAttribute(name, options);
  }
  inputValue(selector: string, options?: Options) {
    return this.locator(selector).inputValue(options);
  }
  isVisible(selector: string) {
    return this.locator(selector).isVisible();
  }
  inspect(selector: string, options?: Options) {
    return this.locator(selector).inspect(options);
  }
  /** Say how large elements are and how they lie to each other; takes selectors and locators. */
  measure(...elements: (string | Locator)[]) {
    const selectors = elements.flat().map((element) => {
      const locator = typeof element === 'string' ? this.locator(element) : element;
      if (locator._page._id !== this._id) throw new Error('measure takes elements of one page');
      return locator._selector;
    });
    return this._call('measure', selectors);
  }
  /** Look for what is wrong with the layout: overflow, covered controls, cut texts, distorted images. */
  layout(options?: Options) {
    return this._call('layout', options);
  }
  $$eval(selector: string, fn: Function | string, arg?: unknown) {
    return this.locator(selector).evaluateAll(fn, arg);
  }
  $eval(selector: string, fn: Function | string, arg?: unknown) {
    return this.locator(selector).first().evaluate(fn, arg);
  }

  evaluate(fn: Function | string, arg?: unknown): Promise<any> {
    const isFunction = typeof fn === 'function' || isFunctionText(fn);
    return this._call('evaluate', isFunction ? toFunction(fn) : String(fn), isFunction, arg);
  }
  text(selector = 'body'): Promise<string> {
    return this.locator(selector).first().innerText();
  }
  content(): Promise<string> {
    return this._call('evaluate', 'document.documentElement.outerHTML', false);
  }
  /** Main content of the page as Markdown, without menus and forms. */
  markdown(options?: Options): Promise<string> {
    return this._call('markdown', options);
  }
  addStyleTag({ content, url }: Options): Promise<void> {
    const add = (style: { content?: string; url?: string }) => {
      const tag = document.createElement(style.url ? 'link' : 'style') as HTMLLinkElement;
      if (style.url) Object.assign(tag, { rel: 'stylesheet', href: style.url });
      else tag.textContent = style.content ?? '';
      document.head.append(tag);
    };
    return this.evaluate(add, { content, url });
  }
  addScriptTag({ content, url, type }: Options): Promise<void> {
    const add = (script: { content?: string; url?: string; type?: string }) =>
      new Promise<void>((resolve, reject) => {
        const tag = document.createElement('script');
        if (script.type) tag.type = script.type;
        if (script.url) {
          tag.onload = () => resolve();
          tag.onerror = () => reject(new Error(`Cannot load ${script.url}`));
          tag.src = script.url;
        } else tag.textContent = script.content ?? '';
        document.head.append(tag);
        if (!script.url) resolve();
      });
    return this.evaluate(add, { content, url, type });
  }
  snapshot(options?: Options): Promise<string> {
    return this._call('snapshot', options);
  }
  screenshot(options?: Options): Promise<string> {
    return this._call('screenshot', options);
  }

  onDialog(action: 'accept' | 'dismiss', text?: string) {
    return this._call('onDialog', action, text);
  }
  dialogs() {
    return this._call('dialogs');
  }
  console(options?: Options) {
    return this._call('console', options);
  }
  request(url: string, options?: Options) {
    return this._call('request', url, options);
  }
  /**
   * Write data to a new file on the user's computer, for example rows that are too many to return.
   * @param name File name such as `orders.csv`; its ending decides how rows are written.
   * @param data Text, or anything that JSON can hold; for `.csv` a list of rows or objects.
   * @returns Path and size of the file.
   */
  async save(name: string, data: unknown): Promise<{ path: string; bytes: number }> {
    return this._call('save', name, encodeFile(fileText(String(name), data)));
  }
  /**
   * Run `action` and return the download it starts. Without an action, later calls are held back
   * until the download is expected, so that the step that starts it cannot come first.
   * @param action Step that starts the download.
   * @param options `timeout` in milliseconds.
   * @returns Path, address and size of the file.
   */
  async waitForDownload(action?: () => unknown, options?: Options) {
    const expected = this._call<string>('download.expect');
    if (!action) holdBackUntil(expected);
    const token = await expected;
    try {
      await action?.();
      return await this._call('download.wait', token, options);
    } finally {
      // After a failed step, other scripts need not wait for a download that will not come.
      this._call('download.forget', token).catch(() => undefined);
    }
  }
  /** Run `action` and return the page it opens. */
  async waitForPopup(action?: () => unknown, options?: Options): Promise<Page> {
    const expected = this._call('popup.expect');
    if (!action) holdBackUntil(expected);
    const token = await expected;
    await action?.();
    return new Page(await this._call('popup.wait', token, options));
  }
  pickElement(prompt?: string, options?: Options) {
    return this._call('pickElement', prompt, options);
  }
  /**
   * Bring the tab to the front, ask the user to do something there, such as signing in, and wait
   * until they press Done.
   * @param message What to do, in the user's language.
   * @param options `selector` of an element to point at.
   */
  handoff(message: string, options?: Options): Promise<void> {
    return this._call('handoff', message, options);
  }
  emulateMedia(options?: Options) {
    return this._call('emulateMedia', options);
  }
  setViewportSize(size: Options | null) {
    return this._call('setViewportSize', size);
  }
  bringToFront() {
    return this._call('bringToFront');
  }
  close() {
    return this._call('close');
  }
  help(name?: string) {
    return help(name);
  }
}

explainUnsupported(Page.prototype, Locator.prototype);

/**
 * Recognize what `expect` can wait for.
 * @param value Argument of `expect`.
 */
function subjectOf(value: unknown): Subject | undefined {
  const isPage = value instanceof Page;
  if (!isPage && !(value instanceof Locator)) return undefined;
  const page = isPage ? value : value._page;
  // There can be more root elements, in the shadow DOM of pages that are built from parts.
  const selector = isPage ? 'html >> nth=0' : value._selector;
  return {
    name: isPage ? 'page' : value.toString(),
    kind: isPage ? 'page' : 'locator',
    check: (expectation, what, options) =>
      page._call('expect', { ...expectation, selector }, what, options),
  };
}
const expect = createExpect(subjectOf, pause);

/**
 * Convert a value to text for logs and results.
 * @param value Anything a script can produce.
 */
function format(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  if (value instanceof Error) return value.stack ?? value.message;
  const seen = new WeakSet();
  const text = JSON.stringify(value, (_key, item) => {
    if (item instanceof Page) return `Page(${item._id} ${item.url()})`;
    if (item instanceof Locator) return item.toString();
    if (item instanceof Map) return Object.fromEntries(item);
    if (item instanceof Set) return [...item];
    if (item instanceof RegExp || typeof item === 'function' || typeof item === 'bigint')
      return String(item);
    if (item && typeof item === 'object') {
      if (seen.has(item)) return '[circular]';
      seen.add(item);
    }
    return item;
  });
  return text ?? String(value);
}

/** Names that exist in every page, or in many, and that scripts take for granted. */
const PAGE_GLOBALS = new Set([
  '$',
  'alert',
  'document',
  'DOMParser',
  'Element',
  'getComputedStyle',
  'getSelection',
  'history',
  'HTMLElement',
  'innerHeight',
  'innerWidth',
  'jQuery',
  'localStorage',
  'MutationObserver',
  'scrollBy',
  'scrollTo',
  'sessionStorage',
  'window',
]);

/**
 * Make `location` an error in scripts, like everything else that belongs to a page. The worker has one,
 * too, and its address would be taken for that of the page. A script can still declare the name.
 */
function hideLocation(): void {
  const refuse = () => {
    throw new ReferenceError('location is not defined');
  };
  Object.defineProperty(self, 'location', { get: refuse, set: refuse });
}

/**
 * Say what to do about an error whose message alone does not help.
 * @param error Error of a script.
 * @returns Text to put after the message; empty when there is nothing to add.
 */
function adviceFor({ name, message }: Error): string {
  const missing = /\b(?:page|tabs|expect|locator|getBy\w+|frameLocator)\b.* is not a function/;
  if (missing.test(message))
    return '. Not every Playwright method exists here; page.help() lists what does';
  // Errors of the page itself have another name here, so they do not get this.
  const unknown = name === 'ReferenceError' && /^(\S+) is not defined$/.exec(message)?.[1];
  if (unknown === 'location')
    return '. Scripts do not run in the page; page.url() is its address, and page.goto(url) opens another one';
  if (unknown && PAGE_GLOBALS.has(unknown))
    return '. Scripts do not run in the page; use a locator, or page.evaluate(fn) for a function that has to';
  return '';
}

/**
 * Describe a script error: message plus the script lines involved.
 * @param error Thrown value.
 */
function describe(error: unknown): string {
  if (!(error instanceof Error)) return format(error);
  // The function wrapper adds two lines before the script's first one.
  const lines = [...(error.stack ?? '').matchAll(/<anonymous>:(\d+):\d+\)?$/gm)]
    .map((m) => Number(m[1]) - 2)
    .filter((n) => n > 0);
  const name = error.name === 'Error' ? '' : `${error.name}: `;
  return `${name}${error.message}${adviceFor(error)}${lines.length ? ` (script line ${lines[0]})` : ''}`;
}

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;
const state: Record<string, unknown> = {};

/** More of one text never fits into a result, so it need not leave the worker. */
const MAX_TEXT_CHARS = 40_000;
/** Console output of one script that is kept. A loop can write without end. */
const MAX_LOG_CHARS = 1_000_000;

/**
 * Run one script and report its result.
 * @param message Run request with the code and the starting tab.
 */
async function run(message: Extract<ToSandbox, { type: 'run' }>): Promise<void> {
  const runId = message.runId;
  currentRun = runId;
  isRunning = true;
  const page = new Page(message.page);
  let logged = 0;
  const log = (...values: unknown[]) => {
    if (logged > MAX_LOG_CHARS) return;
    const text = values.map(format).join(' ').slice(0, MAX_TEXT_CHARS);
    logged += text.length;
    const more = logged > MAX_LOG_CHARS ? '\n… later console output was dropped' : '';
    post({ type: 'log', runId, text: text + more });
  };
  const console = { log, info: log, debug: log, warn: log, error: log };
  /** Number of addresses that are being opened. */
  let opening = 0;
  const tabs = {
    list: () => call(page._id, 'tabs.list'),
    async open(url: string, options?: Options) {
      const isAlone = !opening;
      opening += 1;
      try {
        return new Page(await call(page._id, 'tabs.open', url, options, isAlone));
      } finally {
        opening -= 1;
      }
    },
    use: async (tab: number | string) => new Page(await call(page._id, 'tabs.use', tab)),
  };
  try {
    // In a block of its own the script may declare variables with the names of the parameters, such
    // as `state`. The code starts on the first line, so that line numbers in errors stay right.
    const body = `{${message.code}\n}`;
    const script = new AsyncFunction('page', 'tabs', 'state', 'console', 'expect', body);
    const value = await script(page, tabs, state, console, expect);
    const output = value === undefined ? undefined : format(value);
    const outputLength = output?.length;
    post({ type: 'done', runId, output: output?.slice(0, MAX_TEXT_CHARS), outputLength });
  } catch (error) {
    post({ type: 'done', runId, error: describe(error) });
  } finally {
    endRun();
  }
}

boundTimers();
hideLocation();
self.addEventListener('message', (event: MessageEvent) => {
  const message = event.data as ToSandbox;
  if (message.type === 'run') void run(message);
  else if (message.type === 'event') {
    if (message.runId === currentRun) void dispatch(message.listener, message.data);
  } else if (message.type === 'abort') {
    if (message.runId === currentRun) [...waits].forEach((fail) => fail(new Error(message.reason)));
  } else if (message.type === 'reply') {
    const entry = pending.get(message.id);
    pending.delete(message.id);
    if (entry && message.url !== undefined) urls.set(entry.tabId, message.url);
    if (message.error !== undefined) entry?.reject(new Error(message.error));
    else entry?.resolve(message.value);
  }
});
