/** Calls into the in-page engine, and the mapping from selectors to page frames. */
import type { EngineOp, EngineOps, EngineReply, Point } from '@mcp-chrome-pro/engine';
import { splitSelectorByFrame, stringifySelector } from '@mcp-chrome-pro/engine/locators';
import { poll, sleep, type Attempt } from './clock';
import { messageOf, ToolError } from './errors';
import { quietTime } from './traffic';

/** What an operation needs to know about the run it belongs to. */
export interface OperationContext {
  tabId: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /**
   * Stop early when nothing matches and the page has come to rest. Off when the script set a
   * timeout itself, and for explicit waits.
   */
  eager?: boolean;
}

/** How long a page must be at rest before a missing element counts as an error. */
const IDLE_MS = 2000;

/** Small numbers for frames, used as snapshot ref prefixes (`f3e12`). The main frame is 0. */
const frameNumbers = new Map<string, number>();
const framesByNumber = new Map<string, number>();
let lastFrameNumber = 0;

/**
 * Number of a frame, stable for as long as the worker lives.
 * @param tabId Tab id.
 * @param frameId Chrome frame id.
 * @returns 0 for the main frame, a positive number otherwise.
 */
function frameNumber(tabId: number, frameId: number): number {
  if (frameId === 0) return 0;
  const key = `${tabId}:${frameId}`;
  let number = frameNumbers.get(key);
  if (!number) {
    number = ++lastFrameNumber;
    frameNumbers.set(key, number);
    framesByNumber.set(`${tabId}:${number}`, frameId);
  }
  return number;
}

/**
 * Runs in the page: forward one call to the engine if it is loaded.
 * @param op Operation name.
 * @param arg Operation arguments.
 * @param seq Frame number.
 */
function invoke(op: string, arg: unknown, seq: number): EngineReply | Promise<EngineReply> {
  const engine = globalThis.__mcpEngine;
  return engine ? engine.call(op as never, arg as never, seq) : { s: 'missing' };
}

/**
 * Call the engine once, injecting it first when the document does not have it.
 * @param tabId Tab id.
 * @param frameId Chrome frame id.
 * @param op Operation name.
 * @param arg Operation arguments; must be JSON-serializable.
 * @returns The engine's reply. A document that is being replaced counts as "wait".
 */
export async function callEngine<K extends EngineOp>(
  tabId: number,
  frameId: number,
  op: K,
  arg: EngineOps[K],
): Promise<EngineReply> {
  const target = { tabId, frameIds: [frameId] };
  const args = [op, JSON.parse(JSON.stringify(arg)), frameNumber(tabId, frameId)] as const;
  const attempt = async () => {
    const [result] = await chrome.scripting.executeScript({
      target,
      func: invoke,
      args: args as unknown as [string, unknown, number],
      injectImmediately: true,
    });
    return (
      (result?.result as EngineReply | undefined) ?? { s: 'wait' as const, why: 'page is loading' }
    );
  };
  try {
    const reply = await attempt();
    if (reply.s !== 'missing') return reply;
    await chrome.scripting.executeScript({
      target,
      files: ['/engine.js'],
      injectImmediately: true,
    });
    return await attempt();
  } catch (error) {
    return classifyInjectionError(tabId, messageOf(error));
  }
}

/**
 * Decide whether a failed injection is worth retrying.
 * @param tabId Tab id, for the message.
 * @param message Chrome's error text.
 * @returns A wait reply for documents in transition; throws for pages that can never be scripted.
 */
function classifyInjectionError(tabId: number, message: string): EngineReply {
  if (/No tab with id|tab was closed/i.test(message))
    throw new ToolError(`Tab ${tabId} is closed.`);
  if (/cannot access|cannot be scripted|gallery|chrome:\/\/|extension:\/\//i.test(message)) {
    throw new ToolError(`Chrome does not let extensions act on this page: ${message}`);
  }
  if (/error page/i.test(message)) return { s: 'wait', why: 'the tab shows an error page' };
  return { s: 'wait', why: `page is not ready (${message})` };
}

/**
 * Turn an engine reply into a polling attempt.
 * @param reply Engine reply.
 * @param what Operation description for errors.
 */
function toAttempt<T>(reply: EngineReply, what: string): Attempt<T> {
  if (reply.s === 'ok') return { done: true, value: (reply.v ?? null) as T };
  if (reply.s === 'error') throw new ToolError(`${what}: ${reply.message}`);
  return { done: false, why: reply.s === 'wait' ? reply.why : 'page is not ready' };
}

/** A selector bound to the frame it applies to. */
export interface FrameTarget {
  frameId: number;
  selector: string;
  /** Iframe elements on the way from the main frame, outermost first. */
  path: { frameId: number; selector: string }[];
}

/**
 * Accept snapshot refs written as `e12`, `f3e12`, `ref=e12` or `[ref=e12]`.
 * @param selector Selector from the script.
 * @returns The ref, or undefined for ordinary selectors.
 */
export function parseRef(selector: string): string | undefined {
  return /^\s*(?:\[?(?:aria-)?ref=)?((?:f\d+)?e\d+)\]?\s*$/.exec(selector)?.[1];
}

/**
 * Find the child frame that an iframe element shows.
 * @param tabId Tab id.
 * @param frameId Frame containing the iframe element.
 * @param selector Selector of the iframe element.
 * @returns The child's frame id, or a reason to try again.
 */
async function childFrame(
  tabId: number,
  frameId: number,
  selector: string,
): Promise<Attempt<number>> {
  const what = `frame "${selector}"`;
  const check = toAttempt<null>(await callEngine(tabId, frameId, 'frame', { selector }), what);
  if (!check.done) return check;
  const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
  const children = frames.filter((frame) => frame.parentFrameId === frameId);
  if (!children.length) return { done: false, why: 'the iframe has not loaded' };
  if (children.length === 1) return { done: true, value: children[0].frameId };

  // Several siblings: make sure each one listens, send a token through the element, see who got it.
  const token = crypto.randomUUID();
  await Promise.all(
    children.map((c) => callEngine(tabId, c.frameId, 'frameToken', {}).catch(() => null)),
  );
  await callEngine(tabId, frameId, 'frame', { selector, token });
  for (let round = 0; round < 5; round += 1) {
    const replies = await Promise.all(
      children.map((c) => callEngine(tabId, c.frameId, 'frameToken', {}).catch(() => null)),
    );
    const index = replies.findIndex((reply) => reply?.s === 'ok' && reply.v === token);
    if (index >= 0) return { done: true, value: children[index].frameId };
  }
  return { done: false, why: 'the iframe did not answer' };
}

/**
 * Resolve a selector to a frame, entering iframes where it asks to.
 * @param tabId Tab id.
 * @param selector Playwright selector or snapshot ref.
 * @returns The target, or a reason to try again.
 */
async function resolveOnce(tabId: number, selector: string): Promise<Attempt<FrameTarget>> {
  const ref = parseRef(selector);
  if (ref) {
    const number = Number(/^f(\d+)/.exec(ref)?.[1] ?? 0);
    const frameId = number ? framesByNumber.get(`${tabId}:${number}`) : 0;
    if (frameId === undefined) throw new ToolError(`Ref ${ref} is unknown. Take a new snapshot.`);
    const path = refPaths.get(`${tabId}:${frameId}`) ?? [];
    return { done: true, value: { frameId, selector: `aria-ref=${ref}`, path } };
  }
  const { chunks } = splitSelectorByFrame(selector);
  const parts = chunks.map((chunk) => stringifySelector(chunk));
  const path: FrameTarget['path'] = [];
  let frameId = 0;
  for (const part of parts.slice(0, -1)) {
    const child = await childFrame(tabId, frameId, part);
    if (!child.done) return child;
    path.push({ frameId, selector: part });
    frameId = child.value;
  }
  return { done: true, value: { frameId, selector: parts.at(-1)!, path } };
}

/** An iframe as the sandbox receives it. */
export interface FrameData {
  url: string;
  name: string;
  /** Selectors of the iframe elements on the way to it, joined for entering them. */
  selector: string;
}

/** Selector step from an iframe element to its document. */
const ENTER = ' >> internal:control=enter-frame >> ';
const MAX_LISTED_FRAMES = 50;

/**
 * List the iframes of a tab that have loaded, nested ones included.
 * @param tabId Tab id.
 * @returns At most 50 iframes; each parent comes before its children.
 */
export async function listFrames(tabId: number): Promise<FrameData[]> {
  const urls = new Map(
    ((await chrome.webNavigation.getAllFrames({ tabId })) ?? []).map((f) => [f.frameId, f.url]),
  );
  const result: FrameData[] = [];
  const visit = async (frameId: number, prefix: string): Promise<void> => {
    const all = 'iframe, frame';
    const reply = await callEngine(tabId, frameId, 'read', { selector: all, kind: 'count' });
    const count = reply.s === 'ok' ? (reply.v as number) : 0;
    for (let i = 0; i < count && result.length < MAX_LISTED_FRAMES; i += 1) {
      const selector = `${all} >> nth=${i}`;
      const child = await childFrame(tabId, frameId, selector).catch(() => undefined);
      if (!child?.done) continue;
      const attribute = { selector, kind: 'attribute', name: 'name' } as const;
      const name = await callEngine(tabId, frameId, 'read', attribute);
      result.push({
        url: urls.get(child.value) ?? '',
        name: name.s === 'ok' ? String(name.v ?? '') : '',
        selector: prefix + selector,
      });
      await visit(child.value, prefix + selector + ENTER);
    }
  };
  await visit(0, '');
  return result;
}

/** How each frame seen in a snapshot was reached, so its refs can be clicked later. */
const refPaths = new Map<string, FrameTarget['path']>();

/**
 * Find the frame behind an iframe ref of a snapshot and remember how to reach it.
 * @param tabId Tab id.
 * @param parent Frame the ref belongs to and how it was reached.
 * @param ref Ref of the iframe element.
 * @returns The child frame, or undefined when it cannot be read now.
 */
export async function frameOfRef(
  tabId: number,
  parent: { frameId: number; path: FrameTarget['path'] },
  ref: string,
): Promise<{ frameId: number; path: FrameTarget['path'] } | undefined> {
  const selector = `aria-ref=${ref}`;
  const child = await childFrame(tabId, parent.frameId, selector);
  if (!child.done) return undefined;
  const path = [...parent.path, { frameId: parent.frameId, selector }];
  refPaths.set(`${tabId}:${child.value}`, path);
  return { frameId: child.value, path };
}

/**
 * Help with a selector that matched nothing: look for it in iframes, then for similar elements.
 * @param tabId Tab id.
 * @param selector Selector as the script wrote it.
 * @returns Text to append to the error; empty when there is nothing useful to say.
 */
async function explainMissing(tabId: number, selector: string): Promise<string> {
  try {
    const { chunks } = splitSelectorByFrame(selector);
    if (chunks.length > 1) return '';
    const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
    for (const frame of frames.filter(({ parentFrameId }) => parentFrameId === 0).slice(0, 10)) {
      const reply = await callEngine(tabId, frame.frameId, 'read', { selector, kind: 'count' });
      if (reply.s !== 'ok' || !reply.v) continue;
      const path = new URL(frame.url).pathname;
      const iframe = path.length > 1 ? `iframe[src*="${path}"]` : 'iframe';
      return `\nIt exists inside an iframe: page.frameLocator('${iframe}').locator(…)`;
    }
    const reply = await callEngine(tabId, 0, 'suggest', { selector });
    const similar = reply.s === 'ok' ? (reply.v as string[]) : [];
    return similar.length ? `\nSimilar elements:\n${similar.map((s) => `  ${s}`).join('\n')}` : '';
  } catch {
    // The original error matters more than the hint.
    return '';
  }
}

/**
 * Run an engine operation on a selector, retrying until it succeeds or time runs out.
 * @param ctx Tab, timeout and abort signal.
 * @param op Operation name.
 * @param arg Operation arguments; `selector` may cross frames.
 * @param what Description for errors, e.g. `click "#save"`.
 * @returns The operation's value and the frame it ran in.
 */
export async function runEngine<T, K extends EngineOp = EngineOp>(
  ctx: OperationContext,
  op: K,
  arg: EngineOps[K] & { selector: string },
  what: string,
): Promise<{ value: T; target: FrameTarget }> {
  let missing = false;
  const attempt = async (): Promise<Attempt<{ value: T; target: FrameTarget }>> => {
    const resolved = await resolveOnce(ctx.tabId, arg.selector);
    if (!resolved.done) return resolved;
    const target = resolved.value;
    const reply = await callEngine(ctx.tabId, target.frameId, op, {
      ...arg,
      selector: target.selector,
    });
    missing = reply.s === 'wait' && reply.idleMs !== undefined;
    if (missing && target.selector.startsWith('aria-ref=')) {
      throw new ToolError(`${what}: this ref is gone from the page. Take a new snapshot.`);
    }
    const result = toAttempt<T>(reply, what);
    if (result.done) return { done: true, value: { value: result.value, target } };
    const idle = reply.s === 'wait' ? (reply.idleMs ?? 0) : 0;
    if (ctx.eager && idle >= IDLE_MS && quietTime(ctx.tabId) >= IDLE_MS) {
      const why = `${result.why}, and the page has been idle for ${IDLE_MS / 1000}s (pass {timeout} to wait longer)`;
      return { ...result, why, giveUp: true };
    }
    return result;
  };
  try {
    return await poll(attempt, ctx.timeoutMs, what, ctx.signal);
  } catch (error) {
    if (!missing || ctx.signal?.aborted || !(error instanceof ToolError)) throw error;
    throw new ToolError(error.message + (await explainMissing(ctx.tabId, arg.selector)));
  }
}

/**
 * Wait until the page has drawn twice, or 150ms when it does not draw at all.
 * @param tabId Tab id.
 */
async function nextFrame(tabId: number): Promise<void> {
  const drawn = chrome.scripting.executeScript({
    target: { tabId },
    func: () =>
      new Promise<null>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
      ),
  });
  await Promise.race([drawn.catch(() => undefined), sleep(150)]);
}

/**
 * Convert a point inside a frame to main-frame viewport coordinates, revealing the iframes on the
 * way and checking that nothing covers them.
 * @param tabId Tab id.
 * @param target Frame the point belongs to.
 * @param point Point in that frame's viewport.
 * @returns The main-frame point, or a reason to try again.
 */
export async function toPagePoint(
  tabId: number,
  target: FrameTarget,
  point: Point,
): Promise<Attempt<Point>> {
  let result = point;
  for (const { frameId, selector } of [...target.path].reverse()) {
    const reveal = toAttempt<Point & { scrolled?: boolean }>(
      await callEngine(tabId, frameId, 'frameOrigin', { selector }),
      'iframe',
    );
    if (!reveal.done) return reveal;
    // Input is routed to out-of-process iframes by the last drawn frame, so let the page draw the
    // new scroll position before anything is clicked.
    if (reveal.value.scrolled) {
      await nextFrame(tabId);
      return { done: false, why: 'the page is scrolling' };
    }
    const checked = toAttempt<Point>(
      await callEngine(tabId, frameId, 'frameOrigin', { selector, point: result }),
      'iframe',
    );
    if (!checked.done) return checked;
    result = { x: checked.value.x + result.x, y: checked.value.y + result.y };
  }
  return { done: true, value: result };
}
