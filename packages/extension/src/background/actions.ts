/** Element actions: wait for the element, then act with real input events. */
import type { ActionState, Landing, Point, ReadKind } from '@mcp-chrome-pro/engine';
import { poll, sleep, untilAborted } from './clock';
import { barJumps, send, steady } from './debugger';
import {
  callEngine,
  runEngine,
  toPagePoint,
  type FrameTarget,
  type OperationContext,
} from './engine-client';
import { DebuggerUnavailableError, ToolError } from './errors';
import { heldMask, insertText, modifierMask, pressKey, typeText } from './keyboard';
import { mark, settle } from './navigation';
import { waiting } from './steps';

export interface ClickOptions {
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  modifiers?: string[];
  position?: Point;
  force?: boolean;
  strict?: boolean;
}

/** What actions wait for, as shown in the error about the time limit. */
export const STANDSTILL = 'the page to stand still';
const INPUT = 'Chrome to deliver the input';
const LOADING = 'the page that it opened';
const IN_PAGE = 'the script in the page to end';

const BUTTON_BITS = { left: 1, right: 2, middle: 4 } as const;

type LocateOptions = Pick<ClickOptions, 'position' | 'force' | 'strict'> & { watch?: boolean };

/**
 * Wait until an element can receive input and find where it is on the page.
 * @param ctx Tab, timeout and abort signal.
 * @param selector Playwright selector or ref.
 * @param states States to wait for.
 * @param options Position, force, strictness, and whether to record where the input lands.
 * @param what Description for errors.
 * @returns Point in main-frame viewport coordinates, and the frame the element is in.
 */
async function locateTarget(
  ctx: OperationContext,
  selector: string,
  states: ActionState[],
  options: LocateOptions,
  what: string,
): Promise<{ point: Point; target: FrameTarget }> {
  const { position, force, strict, watch } = options;
  return poll(
    async () => {
      const { value, target } = await runEngine<Point, 'target'>(
        ctx,
        'target',
        { selector, states, position, force, strict, watch },
        what,
      );
      const point = await toPagePoint(ctx.tabId, target, value);
      return point.done ? { done: true, value: { point: point.value, target } } : point;
    },
    ctx.timeoutMs,
    what,
    ctx.signal,
  );
}

/**
 * Like `locateTarget`, for callers that need only the point.
 * @returns Point in main-frame viewport coordinates.
 */
async function locate(...args: Parameters<typeof locateTarget>): Promise<Point> {
  return (await locateTarget(...args)).point;
}

/**
 * Move the mouse and click at a point.
 * @param tabId Target tab.
 * @param point Main-frame viewport point.
 * @param options Button, click count and modifier keys, in addition to those held down.
 */
export async function clickAt(
  tabId: number,
  point: Point,
  options: ClickOptions = {},
): Promise<void> {
  const button = options.button ?? 'left';
  const modifiers = modifierMask(options.modifiers) | heldMask(tabId);
  const event = (type: string, extra: object) =>
    send(tabId, 'Input.dispatchMouseEvent', { type, ...point, modifiers, ...extra });
  const commands = [event('mouseMoved', { button: 'none' })];
  for (let clickCount = 1; clickCount <= (options.clickCount ?? 1); clickCount += 1) {
    commands.push(event('mousePressed', { button, buttons: BUTTON_BITS[button], clickCount }));
    commands.push(event('mouseReleased', { button, buttons: 0, clickCount }));
  }
  await Promise.all(commands);
}

/**
 * Send input until the page has received it. A busy browser sometimes drops input for a moment,
 * for example right after it started, and a press that would have hit another element is kept from
 * the page. Only repeated when the page noticed nothing, so nothing happens twice.
 * @param ctx Tab, timeout and abort signal.
 * @param what Description for errors.
 * @param attempt Sends the input once. Returns true when the page received it, otherwise false or
 *   the reason to try again; throws when trying again could repeat something.
 */
async function deliver(
  ctx: OperationContext,
  what: string,
  attempt: () => Promise<boolean | string>,
): Promise<void> {
  await poll(
    async () => {
      const result = await attempt();
      if (result === true) return { done: true, value: null };
      return { done: false, why: result || 'the page received no input, or does not accept it' };
    },
    ctx.timeoutMs,
    what,
    ctx.signal,
  );
}

/**
 * Where the last watched input went.
 * @param ctx Tab of the operation.
 * @param frameId Frame the input was meant for.
 * @returns What became of the input. A document that is gone counts as `target`, because the input
 *   made it go away.
 */
async function landing(ctx: OperationContext, frameId: number): Promise<Landing> {
  const reply = await callEngine(ctx.tabId, frameId, 'landed', {}).catch(() => null);
  return reply?.s === 'ok' ? (reply.v as Landing) : { at: 'target' };
}

/**
 * Click an element and make sure that it received the click. When the element moves away at the
 * last moment, the click is kept from whatever took its place and repeated. An element that moves
 * between press and release got half a click, which is an error, because pressing it again could
 * have an effect twice. Falls back to DOM events when the debugger cannot be attached. If the click
 * starts a navigation, waits until the new document is usable.
 * @param ctx Tab, timeout and abort signal.
 * @param selector Playwright selector or ref.
 * @param options Click options; `force` also skips the check of who received the click.
 */
export async function click(
  ctx: OperationContext,
  selector: string,
  options: ClickOptions = {},
): Promise<void> {
  const what = `click "${selector}"`;
  const since = mark();
  try {
    await deliver(ctx, what, async () => {
      const { point, target } = await locateTarget(
        ctx,
        selector,
        ['visible', 'enabled', 'stable'],
        { ...options, watch: !options.force },
        what,
      );
      // Nothing checks a forced click, an iframe does not see clicks that miss it, and a jump in the
      // middle of a click cannot be repaired, so for these the position has to be right the first
      // time.
      const exact = options.force || target.path.length > 0 || (await barJumps());
      if (exact && (await waiting(ctx, STANDSTILL, steady(ctx.tabId))))
        return 'the page was still moving';
      ctx.signal?.throwIfAborted();
      await waiting(ctx, INPUT, clickAt(ctx.tabId, point, options));
      if (options.force) return true;
      const landed = await landing(ctx, target.frameId);
      if (landed.at === 'released') {
        throw new ToolError(
          `${what}: the element was pressed but not clicked, because it moved away before the release. Look at the page, then click again if needed`,
        );
      }
      if (landed.at !== 'other') return landed.at === 'target';
      if (landed.blocked)
        return `the element keeps moving away from under the mouse, leaving ${landed.element}`;
      throw new ToolError(
        `${what}: the element moved away, and ${landed.element} received the click`,
      );
    });
  } catch (error) {
    if (!(error instanceof DebuggerUnavailableError)) throw error;
    const button = { left: 0, middle: 1, right: 2 }[options.button ?? 'left'];
    await runEngine(
      ctx,
      'domClick',
      { selector, button, count: options.clickCount, strict: options.strict },
      what,
    );
  }
  await waiting(ctx, LOADING, settle(ctx.tabId, since, ctx.signal));
}

/**
 * Replace the content of an input, textarea or contenteditable element.
 * @param ctx Tab, timeout and abort signal.
 * @param selector Playwright selector or ref.
 * @param value New text.
 * @param options Force and strictness.
 */
export async function fill(
  ctx: OperationContext,
  selector: string,
  value: string,
  options: Pick<ClickOptions, 'force' | 'strict'> = {},
): Promise<void> {
  const what = `fill "${selector}"`;
  try {
    await deliver(ctx, what, async () => {
      const { value: result, target } = await runEngine<string, 'fill'>(
        ctx,
        'fill',
        { selector, value, ...options },
        what,
      );
      if (result !== 'needsinput') return true;
      // The engine focused the element and selected its text, so this replaces it.
      const entering = value ? insertText(ctx.tabId, value) : pressKey(ctx.tabId, 'Delete');
      await waiting(ctx, INPUT, entering);
      const reply = await callEngine(ctx.tabId, target.frameId, 'filled', { value }).catch(
        () => null,
      );
      return reply?.s !== 'ok' || reply.v === true;
    });
  } catch (error) {
    if (!(error instanceof DebuggerUnavailableError)) throw error;
    await runEngine(ctx, 'domFill', { selector, value, strict: options.strict }, what);
  }
}

/**
 * Focus an element and press a key or chord on it.
 * @param ctx Tab, timeout and abort signal.
 * @param selector Element to focus, or undefined for the focused one.
 * @param chord Key or chord.
 */
export async function press(
  ctx: OperationContext,
  selector: string | undefined,
  chord: string,
): Promise<void> {
  const since = mark();
  if (selector) {
    const what = `press "${selector}"`;
    await deliver(ctx, what, async () => {
      const { target } = await runEngine(ctx, 'focus', { selector, watch: true }, what);
      await waiting(ctx, INPUT, pressKey(ctx.tabId, chord));
      return (await landing(ctx, target.frameId)).at !== 'nothing';
    });
  } else await waiting(ctx, INPUT, pressKey(ctx.tabId, chord));
  await waiting(ctx, LOADING, settle(ctx.tabId, since, ctx.signal));
}

/**
 * Type text key by key into an element. Stops between two keys when the run is aborted.
 * @param ctx Tab, timeout and abort signal.
 * @param selector Element to focus, or undefined for the focused one.
 * @param text Text to type.
 * @param delay Pause between keys in milliseconds.
 */
export async function type(
  ctx: OperationContext,
  selector: string | undefined,
  text: string,
  delay = 0,
): Promise<void> {
  if (selector) await runEngine(ctx, 'focus', { selector }, `type into "${selector}"`);
  // A long text takes seconds. Once the run is over, the rest must not end up in the next script.
  const typing = typeText(ctx.tabId, text, async () => {
    ctx.signal?.throwIfAborted();
    if (delay > 0) await sleep(delay, ctx.signal);
  });
  await waiting(ctx, INPUT, typing);
}

/**
 * Set a checkbox, radio or switch to a state by clicking it when needed.
 * @param ctx Tab, timeout and abort signal.
 * @param selector Playwright selector or ref.
 * @param checked Wanted state.
 * @param options Click options.
 */
export async function setChecked(
  ctx: OperationContext,
  selector: string,
  checked: boolean,
  options: ClickOptions = {},
): Promise<void> {
  const isChecked = () => read<boolean>(ctx, selector, 'checked', undefined, options.strict);
  if ((await isChecked()) === checked) return;
  await click(ctx, selector, options);
  await poll(
    async () =>
      (await isChecked()) === checked
        ? { done: true, value: null }
        : { done: false, why: 'the state did not change' },
    Math.min(ctx.timeoutMs, 2000),
    `${checked ? 'check' : 'uncheck'} "${selector}"`,
    ctx.signal,
  );
}

/** What an option can be chosen by, and the type each needs. */
const OPTION_FIELDS: Record<string, string> = { value: 'string', label: 'string', index: 'number' };

/**
 * Check one option that a script wants to choose. The engine takes a condition it does not know for
 * one that always holds, and would choose the first option without a word.
 * @param option Value or label, or an object with at least one of `value`, `label` and `index`.
 * @returns The option as the engine expects it; throws for anything else.
 */
export function optionToSelect(option: unknown): Record<string, unknown> {
  if (typeof option === 'string') return { valueOrLabel: option };
  const fields =
    typeof option === 'object' && option !== null
      ? Object.entries(option).filter(([, value]) => value !== undefined && value !== null)
      : [];
  if (fields.length && fields.every(([name, value]) => typeof value === OPTION_FIELDS[name]))
    return Object.fromEntries(fields);
  const hint = typeof option === 'number' ? `"${option}" or {index: ${option}}` : 'its text';
  throw new ToolError(
    `selectOption cannot use ${JSON.stringify(option) ?? 'undefined'}. Give ${hint}, or an object with value (text), label (text) or index (number).`,
  );
}

/**
 * Choose options of a select element.
 * @param ctx Tab, timeout and abort signal.
 * @param selector Playwright selector or ref.
 * @param options Values, labels or `{value,label,index}` objects. An empty list chooses none.
 * @returns Values that are selected now; rejects for options it cannot understand.
 */
export async function select(
  ctx: OperationContext,
  selector: string,
  options: unknown[],
): Promise<string[]> {
  const list = options.map(optionToSelect);
  const { value } = await runEngine<string[], 'select'>(
    ctx,
    'select',
    { selector, options: list },
    `select "${selector}"`,
  );
  return value;
}

/**
 * Move the mouse over an element, once the debugging bar has stopped moving the page.
 * @param ctx Tab, timeout and abort signal.
 * @param selector Playwright selector or ref.
 * @param options Position, force, modifiers and strictness.
 */
export async function hover(
  ctx: OperationContext,
  selector: string,
  options: ClickOptions = {},
): Promise<void> {
  await waiting(ctx, STANDSTILL, steady(ctx.tabId));
  const point = await locate(ctx, selector, ['visible', 'stable'], options, `hover "${selector}"`);
  await send(ctx.tabId, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    ...point,
    button: 'none',
    modifiers: modifierMask(options.modifiers) | heldMask(ctx.tabId),
  });
}

/**
 * Drag one element onto another, once the debugging bar has stopped moving the page. Works for
 * pointer-based and for HTML5 drag and drop.
 * @param ctx Tab, timeout and abort signal.
 * @param from Element to drag.
 * @param to Element to drop on.
 * @param steps Number of mouse moves between the two.
 */
export async function drag(
  ctx: OperationContext,
  from: string,
  to: string,
  steps = 8,
): Promise<void> {
  await waiting(ctx, STANDSTILL, steady(ctx.tabId));
  const start = await locate(ctx, from, ['visible', 'stable'], {}, `drag "${from}"`);
  const mouse = (kind: string, point: Point, buttons: number) =>
    send(ctx.tabId, 'Input.dispatchMouseEvent', {
      type: kind,
      ...point,
      button: kind === 'mouseMoved' && !buttons ? 'none' : 'left',
      buttons,
      clickCount: 1,
      modifiers: heldMask(ctx.tabId),
    });
  await mouse('mouseMoved', start, 0);
  await mouse('mousePressed', start, 1);
  try {
    // A first small move makes libraries with a drag threshold start.
    await mouse('mouseMoved', { x: start.x + 4, y: start.y + 4 }, 1);
    const end = await locate(ctx, to, ['visible'], { force: true }, `drop on "${to}"`);
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      await mouse(
        'mouseMoved',
        { x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t },
        1,
      );
      await sleep(5, ctx.signal);
    }
    await mouse('mouseReleased', end, 0);
  } catch (error) {
    await mouse('mouseReleased', start, 0).catch(() => undefined);
    throw error;
  }
}

/**
 * Read a property of an element, waiting for the element to exist.
 * @param ctx Tab, timeout and abort signal.
 * @param selector Playwright selector or ref.
 * @param kind What to read.
 * @param name Attribute name for `attribute`.
 * @param strict False to use the first of several matches.
 */
export async function read<T>(
  ctx: OperationContext,
  selector: string,
  kind: ReadKind,
  name?: string,
  strict?: boolean,
): Promise<T> {
  const { value } = await runEngine<T, 'read'>(
    ctx,
    'read',
    { selector, kind, name, strict },
    `read ${kind} of "${selector}"`,
  );
  return value;
}

/**
 * Evaluate an expression in the page's own JavaScript world.
 * @param ctx Tab, timeout and abort signal.
 * @param source Function source or expression.
 * @param isFunction Whether to call `source` with `arg`.
 * @param arg JSON-serializable argument.
 * @returns JSON-serializable result; page exceptions become ToolError.
 */
export async function evaluate(
  ctx: OperationContext,
  source: string,
  isFunction: boolean,
  arg: unknown,
): Promise<unknown> {
  const expression = isFunction
    ? `(${source})(${arg === undefined ? '' : JSON.stringify(arg)})`
    : source;
  const evaluation = send(ctx.tabId, 'Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  return evaluationResult(await waiting(ctx, IN_PAGE, untilAborted(evaluation, ctx.signal)));
}

/**
 * Take the value out of a protocol evaluation.
 * @param response Response of `Runtime.evaluate` or `Runtime.callFunctionOn`.
 * @returns JSON-serializable value; page exceptions become ToolError.
 */
export function evaluationResult(response: any): unknown {
  if (response.exceptionDetails) {
    const { exception, text } = response.exceptionDetails;
    throw new ToolError(`Page error: ${exception?.description ?? exception?.value ?? text}`);
  }
  return response.result?.value ?? response.result?.unserializableValue ?? null;
}
