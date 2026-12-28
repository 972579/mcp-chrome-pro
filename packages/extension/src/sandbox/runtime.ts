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
import type { PageInfo } from '../background/page-api';
import type { FromSandbox, ToSandbox } from '../background/script-runner';
import type { ResponseData } from '../background/traffic';
import { help } from './help';

declare const self: {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
};

type Options = Record<string, any>;
type TextMatch = string | RegExp;

const pending = new Map<
  number,
  { resolve: (value: any) => void; reject: (error: Error) => void }
>();
let lastCallId = 0;
let currentRun = 0;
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

/**
 * Call a page method in the extension.
 * @param tabId Target tab.
 * @param method Method name.
 * @param args JSON-serializable arguments.
 * @returns The method's result; rejects with its error message.
 */
function call<T = any>(tabId: number, method: string, ...args: unknown[]): Promise<T> {
  const id = ++lastCallId;
  // Captured here so the error points at the script line that made the call.
  const error = new Error();
  return new Promise((resolve, reject) => {
    pending.set(id, {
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
    if (barrier && method !== 'response.expect') void barrier.then(() => post(message));
    else post(message);
  });
}

/**
 * Hold back all later calls until a wait is in place.
 * @param registration Settles when the wait was registered, or could not be.
 */
function holdBackUntil(registration: Promise<unknown>): void {
  const settled = registration.then(
    () => undefined,
    () => undefined,
  );
  barrier = settled;
  void settled.then(() => {
    if (barrier === settled) barrier = undefined;
  });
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
  dispatchEvent(type: string, init?: object, options?: Options) {
    return this._call('dispatchEvent', type, init, options);
  }
  screenshot(options?: Options): Promise<string> {
    return this._page.screenshot({ ...options, selector: this._selector });
  }
  snapshot(options?: Options): Promise<string> {
    return this._page.snapshot({ ...options, selector: this._selector });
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

/** A response, with the methods of Playwright's Response. Its body has already arrived. */
class PageResponse {
  constructor(readonly _data: ResponseData) {}
  url(): string {
    return this._data.url;
  }
  method(): string {
    return this._data.method;
  }
  status(): number {
    return this._data.status;
  }
  ok(): boolean {
    return this._data.status >= 200 && this._data.status < 300;
  }
  headers(): Record<string, string> {
    return this._data.headers;
  }
  text(): string {
    return this._data.body;
  }
  json(): any {
    try {
      return JSON.parse(this._data.body);
    } catch {
      const start = this._data.body.slice(0, 200) || '(empty)';
      throw new Error(`Response of ${this.url()} (${this.status()}) is not JSON: ${start}`);
    }
  }
  /** What a script sees when it returns or logs the response itself. */
  toJSON(): object {
    const { url, method, status, body } = this._data;
    try {
      return { url, method, status, body: JSON.parse(body) };
    } catch {
      return { url, method, status, body };
    }
  }
}

/** One browser tab. */
class Page {
  _id: number;
  _url: string;
  _title: string;
  readonly mouse: Record<string, Function>;
  readonly keyboard: Record<string, Function>;
  readonly network: Record<string, Function>;
  readonly trace: Record<string, Function>;
  readonly gif: Record<string, Function>;

  constructor(info: PageInfo) {
    this._id = info.id;
    this._url = info.url;
    this._title = info.title;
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
    this._url = info.url;
    this._title = info.title;
  }

  get id() {
    return this._id;
  }
  /** Address known from the last navigation call; use `await page.info()` for the live one. */
  url(): string {
    return this._url;
  }
  async info(): Promise<PageInfo> {
    const info = await this._call<PageInfo>('info');
    this._url = info.url;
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
   * with the first match or error; an action can also be passed in.
   * @param match Part of the address, glob, regular expression or predicate.
   * @param actionOrOptions Step that causes the request, or the options.
   * @param maybeOptions Options when an action is given; `timeout` in milliseconds.
   * @returns The first matching response; rejects when the action fails or nothing matches in time.
   */
  waitForResponse(
    match?: string | RegExp | ((response: PageResponse) => unknown),
    actionOrOptions?: (() => unknown) | Options,
    maybeOptions?: Options,
  ): Promise<PageResponse> {
    const action = typeof actionOrOptions === 'function' ? actionOrOptions : undefined;
    const options = action ? maybeOptions : (actionOrOptions as Options | undefined);
    const pattern =
      match instanceof RegExp
        ? { regex: match.source, flags: match.flags }
        : typeof match === 'string'
          ? { text: match }
          : undefined;
    const token = this._call<string>('response.expect', pattern);
    holdBackUntil(token);
    const result = (async () => {
      const id = await token;
      try {
        await action?.();
        for (let index = 0; ; index += 1) {
          const data = await this._call<ResponseData>('response.wait', id, index, options);
          const response = new PageResponse(data);
          if (typeof match !== 'function' || (await match(response))) return response;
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
  $$eval(selector: string, fn: Function | string, arg?: unknown) {
    return this.locator(selector).evaluateAll(fn, arg);
  }
  $eval(selector: string, fn: Function | string, arg?: unknown) {
    return this.locator(selector).first().evaluate(fn, arg);
  }

  evaluate(fn: Function | string, arg?: unknown): Promise<any> {
    const isFunction =
      typeof fn === 'function' ||
      /^\s*(async\s*)?(\([^)]*\)|[\w$]+)\s*=>|^\s*(async\s+)?function\b/.test(fn);
    return this._call('evaluate', isFunction ? toFunction(fn) : String(fn), isFunction, arg);
  }
  text(selector = 'body'): Promise<string> {
    return this.locator(selector).first().innerText();
  }
  content(): Promise<string> {
    return this._call('evaluate', 'document.documentElement.outerHTML', false);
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
    const token = await this._call('popup.expect');
    await action?.();
    return new Page(await this._call('popup.wait', token, options));
  }
  pickElement(prompt?: string, options?: Options) {
    return this._call('pickElement', prompt, options);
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
    if (item instanceof Page) return `Page(${item._id} ${item._url})`;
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
  return `${name}${error.message}${lines.length ? ` (script line ${lines[0]})` : ''}`;
}

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;
const state: Record<string, unknown> = {};

/**
 * Run one script and report its result.
 * @param message Run request with the code and the starting tab.
 */
async function run(message: Extract<ToSandbox, { type: 'run' }>): Promise<void> {
  const runId = message.runId;
  currentRun = runId;
  barrier = undefined;
  const page = new Page(message.page);
  const log = (...values: unknown[]) =>
    post({ type: 'log', runId, text: values.map(format).join(' ') });
  const console = { log, info: log, debug: log, warn: log, error: log };
  const tabs = {
    list: () => call(page._id, 'tabs.list'),
    open: async (url: string, options?: Options) =>
      new Page(await call(page._id, 'tabs.open', url, options)),
    use: async (tab: number | string) => new Page(await call(page._id, 'tabs.use', tab)),
  };
  try {
    const script = new AsyncFunction('page', 'tabs', 'state', 'console', message.code);
    const value = await script(page, tabs, state, console);
    post({ type: 'done', runId, output: value === undefined ? undefined : format(value) });
  } catch (error) {
    post({ type: 'done', runId, error: describe(error) });
  }
}

self.addEventListener('message', (event: MessageEvent) => {
  const message = event.data as ToSandbox;
  if (message.type === 'run') void run(message);
  else if (message.type === 'reply') {
    const entry = pending.get(message.id);
    pending.delete(message.id);
    if (message.error !== undefined) entry?.reject(new Error(message.error));
    else entry?.resolve(message.value);
  }
});
