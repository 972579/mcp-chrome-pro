/** Calls into the in-page engine, and the mapping from selectors to page frames. */
import type { EngineOp, EngineOps, EngineReply, Point, Suggestions } from '@mcp-chrome-pro/engine';
import { splitSelectorByFrame, stringifySelector } from '@mcp-chrome-pro/engine/locators';
import { poll, sleep, within, type Attempt } from './clock';
import { messageOf, ToolError } from './errors';
import { waiting, type Step } from './steps';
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
  /** Page call of a script that the operation belongs to, see `waiting`. */
  step?: Step;
  /** The script itself, see `ActedOn`. */
  script?: string;
}

/** How long a page must be at rest before a missing element counts as an error. */
const IDLE_MS = 2000;

/**
 * Longest time for one step in a page, after which the page counts as stuck. Chrome never answers
 * for a document that stopped loading before it had any content. Reading a huge page takes seconds,
 * so this is longer than the usual timeout, which only decides whether to try again.
 */
const STUCK_MS = 10_000;
/** Time for iframes to say which element shows them, when the caller tries again afterwards. */
const LOOKUP_MS = 500;
/** The same for callers that look only once; an iframe that is just starting may be busy. */
const SINGLE_LOOKUP_MS = 1500;
/** Extra time for the other iframes to answer once the first one did. */
const SIBLING_MS = 100;
/**
 * Whoever has not answered for this long is asked again, but gets only `SIBLING_MS` for it. Pages
 * built from parts keep such iframes for good, and every look at them would take the full time.
 */
const GIVEN_UP_MS = 3000;
/** How long an iframe waits for its token before it is sent again; it usually takes some ms. */
const TOKEN_WAIT_MS = 200;
/** Pause before an iframe is asked again whose document is being replaced. */
const REPLACED_MS = 20;

/**
 * Operations that change the page. One without an answer may still happen once the page is free
 * again, so it must not be repeated.
 */
const CHANGING: ReadonlySet<EngineOp> = new Set([
  'fill',
  'domFill',
  'domClick',
  'select',
  'dispatchEvent',
  'preview',
]);

/** Why there is no result yet, when a document does not answer. */
const NO_ANSWER = 'the page does not answer';
/** The same when a document could not be loaded. That does not change by asking again. */
const ERROR_PAGE = 'the tab shows an error page';

/** Small numbers for frames, used as snapshot ref prefixes (`f3e12`). The main frame is 0. */
const frameNumbers = new Map<string, number>();
const framesByNumber = new Map<string, number>();
let lastFrameNumber = 0;
/**
 * Number of the last ref that was given in each frame, by tab and frame number. The next document
 * goes on from there, so that a ref never leads to an element of another page. The numbers never
 * start again, not even after very many: a single large page can use up thousands, and refs of the
 * page before it may still be in use.
 */
const lastRefs = new Map<string, number>();

/** How each frame seen in a snapshot was reached, by tab and Chrome's frame id, to click its refs. */
const refPaths = new Map<string, FrameTarget['path']>();

/**
 * When documents in iframes were first asked without an answer, by tab and Chrome's id of the
 * document. Only those that still have not answered are in it.
 */
const silentSince = new Map<string, number>();

// Browsers stay open for weeks, and every iframe that was read has an entry. Numbers are not given
// again, so a ref from a closed tab never leads into another one.
chrome.tabs.onRemoved.addListener((tabId) => {
  for (const known of [frameNumbers, framesByNumber, lastRefs, refPaths, silentSince])
    for (const key of known.keys()) if (key.startsWith(`${tabId}:`)) known.delete(key);
});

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
 * @param refs Number of the last ref that was given in this frame.
 */
function invoke(
  op: string,
  arg: unknown,
  seq: number,
  refs: number,
): EngineReply | Promise<EngineReply> {
  const engine = globalThis.__mcpEngine;
  return engine ? engine.call(op as never, arg as never, seq, refs) : { s: 'missing' };
}

/**
 * Call the engine once, injecting it first when the document does not have it.
 * @param tabId Tab id.
 * @param frameId Chrome frame id.
 * @param op Operation name.
 * @param arg Operation arguments; must be JSON-serializable.
 * @param limitMs Longest time to wait for the answer. The operation itself cannot be stopped.
 * @returns The engine's reply. A document that is being replaced, or that does not answer in time,
 *   counts as "wait".
 */
export function callEngine<K extends EngineOp>(
  tabId: number,
  frameId: number,
  op: K,
  arg: EngineOps[K],
  limitMs = STUCK_MS,
): Promise<EngineReply> {
  return within(ask(tabId, frameId, op, arg), limitMs, { s: 'wait', why: NO_ANSWER });
}

/**
 * Call the engine once, however long it takes. See `callEngine`, which everyone else uses.
 * @param tabId Tab id.
 * @param frameId Chrome frame id.
 * @param op Operation name.
 * @param arg Operation arguments.
 * @returns The engine's reply; never settles while the document cannot run scripts.
 */
async function ask<K extends EngineOp>(
  tabId: number,
  frameId: number,
  op: K,
  arg: EngineOps[K],
): Promise<EngineReply> {
  const target = { tabId, frameIds: [frameId] };
  const number = frameNumber(tabId, frameId);
  const key = `${tabId}:${number}`;
  const args = [op, JSON.parse(JSON.stringify(arg)), number, lastRefs.get(key) ?? 0] as const;
  const attempt = async () => {
    const [result] = await chrome.scripting.executeScript({
      target,
      func: invoke,
      args: args as unknown as [string, unknown, number, number],
      injectImmediately: true,
    });
    const reply = result?.result as EngineReply | undefined;
    if (reply?.s === 'ok' && reply.refs !== undefined) lastRefs.set(key, reply.refs);
    return reply ?? { s: 'wait' as const, why: 'page is loading' };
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
  if (/error page/i.test(message)) return { s: 'wait', why: ERROR_PAGE };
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

/**
 * Wait until a document changes. Never rejects, because it only makes waiting shorter.
 * @param tabId Tab id.
 * @param frameId Chrome frame id.
 * @param since Number of changes that were taken into account already, if known.
 * @param ms Longest time to wait.
 * @returns The number of changes until now, or undefined when the document does not say.
 */
export async function nextChange(
  tabId: number,
  frameId: number,
  since: number | undefined,
  ms: number,
): Promise<number | undefined> {
  const asking = callEngine(tabId, frameId, 'changed', { since, waitMs: ms });
  const reply = await asking.catch(() => undefined);
  // Without a document there is nothing to look at again, so the full time has to pass.
  if (reply?.s !== 'ok') await sleep(ms);
  return reply?.s === 'ok' ? (reply.v as number) : undefined;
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
 * Forget the silent documents of a tab that are no longer there.
 * @param tabId Tab id.
 * @param present Keys in `silentSince` of the documents that the tab has now.
 */
function forgetSilent(tabId: number, present: Set<string>): void {
  for (const key of silentSince.keys())
    if (key.startsWith(`${tabId}:`) && !present.has(key)) silentSince.delete(key);
}

/**
 * Find out which child frames some iframe elements show. Chrome does not tell, so each element has a
 * token that it passes to its document, and every child frame is asked for the token it got. This is
 * also done when there is only one of each: the element may still be loading while the frame belongs
 * to another one, and a script would then act in the wrong iframe.
 * @param tabId Tab id.
 * @param parentId Frame that contains the iframe elements.
 * @param elements Selectors of the elements by token, as returned by the operation `frame`.
 * @param limitMs Longest time to wait for child frames that do not answer. Those that have not done
 *   so for long, see `GIVEN_UP_MS`, are waited for only briefly.
 * @returns Frame ids by selector. Elements are missing when their document has not loaded, does not
 *   answer, or cannot be scripted.
 */
async function matchFrames(
  tabId: number,
  parentId: number,
  elements: Map<string, string>,
  limitMs: number,
): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
  const children = frames.filter((f) => f.parentFrameId === parentId).map((f) => f.frameId);
  /** Keys in `silentSince` by frame. Another document in the same frame has another one. */
  const documents = new Map(
    frames.map((f) => [f.frameId, `${tabId}:${f.documentId ?? f.frameId}`] as const),
  );
  forgetSilent(tabId, new Set(documents.values()));
  if (!children.length || !elements.size) return found;

  const deadline = Date.now() + limitMs;
  const expected = [...elements.keys()];
  /** Whether nobody looks for a frame any more. */
  const isOver = () => found.size === elements.size || Date.now() >= deadline;
  /** Ask a child frame for its token, waiting for one if need be. Returns whether to ask again. */
  const identify = async (child: number, waitMs?: number): Promise<boolean> => {
    const left = Math.max(deadline - Date.now(), 1);
    const key = documents.get(child)!;
    const asked = Date.now();
    const isGivenUp = asked - (silentSince.get(key) ?? asked) >= GIVEN_UP_MS;
    const asking = ask(tabId, child, 'frameToken', { expected, waitMs });
    // Also when nobody waits for the answer any more: the document is worth the full time again.
    const heard = () => silentSince.delete(key);
    asking.then(heard, heard);
    const silence: EngineReply = { s: 'wait', why: NO_ANSWER };
    const limit = isGivenUp ? Math.min(left, SIBLING_MS) : left;
    const reply = await within(asking, limit, silence).catch(() => undefined);
    if (reply === silence) {
      if (!silentSince.has(key)) silentSince.set(key, asked);
      if (isGivenUp) return false;
    }
    if (!reply || (reply.s === 'wait' && reply.why === ERROR_PAGE)) return false;
    // The document is just being replaced.
    if (reply.s === 'wait' && waitMs) await sleep(REPLACED_MS);
    const selector = reply.s === 'ok' ? elements.get(String(reply.v)) : undefined;
    if (selector) found.set(selector, child);
    return !selector;
  };
  let sending: Promise<unknown> | undefined;
  /** Pass on the tokens that did not arrive yet. Child frames that need it together share one go. */
  const sendTokens = () => {
    const requests = [...elements]
      .filter(([, selector]) => !found.has(selector))
      .map(([token, selector]) => ({ selector, token }));
    return (sending ??= callEngine(
      tabId,
      parentId,
      'frameTokens',
      { requests, send: true },
      limitMs,
    )
      .catch(() => undefined)
      .finally(() => (sending = undefined)));
  };

  // Usually the documents have their tokens from an earlier time. The first question also makes them
  // listen, because otherwise a token would reach the page's own code. A document that does not
  // answer must not hold up the others for long.
  const first = children.map((child) => identify(child));
  await new Promise<void>((resolve) => {
    const answers = first.map((answer) =>
      answer.then(() => found.size === elements.size && resolve()),
    );
    void Promise.all(answers).then(() => resolve());
    void Promise.race(answers).then(() => setTimeout(resolve, SIBLING_MS));
  });
  if (isOver()) return found;

  await new Promise<void>((resolve) => {
    const searches = children.map(async (child, index) => {
      let searching = await first[index];
      while (searching && !isOver()) {
        await sendTokens();
        searching = await identify(child, TOKEN_WAIT_MS);
      }
      if (isOver()) resolve();
    });
    void Promise.all(searches).then(() => resolve());
  });
  return found;
}

/**
 * Get the tokens of some iframe elements, for `matchFrames`.
 * @param tabId Tab id.
 * @param frameId Frame that contains the elements.
 * @param selectors Selectors of the elements.
 * @returns The selectors by token. Those that match no iframe are missing.
 */
async function frameElements(
  tabId: number,
  frameId: number,
  selectors: string[],
): Promise<Map<string, string>> {
  const requests = selectors.map((selector) => ({ selector, token: crypto.randomUUID() }));
  if (!requests.length) return new Map();
  const reply = await callEngine(tabId, frameId, 'frameTokens', { requests }).catch(
    () => undefined,
  );
  const tokens = reply?.s === 'ok' ? (reply.v as (string | null)[]) : [];
  return new Map(
    tokens.flatMap((token, i) => (token === null ? [] : [[token, selectors[i]] as const])),
  );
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
  const arg = { selector, token: crypto.randomUUID() };
  const reply = await callEngine(tabId, frameId, 'frame', arg);
  const token = toAttempt<string>(reply, `frame "${selector}"`);
  if (!token.done) return token;
  const elements = new Map([[token.value, selector]]);
  const child = (await matchFrames(tabId, frameId, elements, LOOKUP_MS)).get(selector);
  return child === undefined
    ? { done: false, why: 'the iframe has not loaded or does not answer' }
    : { done: true, value: child };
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
 * Go into an iframe that was found in a document.
 * @param tabId Tab id.
 * @param frameId Frame that contains the iframe element.
 * @param selector Selector of the element in that frame.
 * @returns The frame it shows, and what makes a selector for elements in it out of one for the
 *   iframe; undefined when it cannot be read.
 */
export async function enterFrame(
  tabId: number,
  frameId: number,
  selector: string,
): Promise<{ frameId: number; prefix: (iframe: string) => string } | undefined> {
  const child = await childFrame(tabId, frameId, selector);
  return child.done ? { frameId: child.value, prefix: (iframe) => iframe + ENTER } : undefined;
}

/**
 * List the iframes of a tab that can be read, nested ones included.
 * @param ctx Tab, timeout and abort signal.
 * @returns `frames`: at most 50 iframes; each parent comes before its children. `unread`: the `src`
 *   of the iframes that are on the page but have not loaded or do not answer; may be empty text.
 */
export async function listFrames(
  ctx: OperationContext,
): Promise<{ frames: FrameData[]; unread: string[] }> {
  const { tabId } = ctx;
  const urls = new Map(
    ((await chrome.webNavigation.getAllFrames({ tabId })) ?? []).map((f) => [f.frameId, f.url]),
  );
  const all = 'iframe, frame';
  const unread: string[] = [];
  /** List the iframes in one frame and below; `prefix` leads to the frame. */
  const visit = async (frameId: number, prefix: string, count: number): Promise<FrameData[]> => {
    const selectors = Array.from(
      { length: Math.min(count, MAX_LISTED_FRAMES) },
      (_, i) => `${all} >> nth=${i}`,
    );
    const elements = await frameElements(tabId, frameId, selectors);
    const children = await matchFrames(tabId, frameId, elements, SINGLE_LOOKUP_MS);
    const lists = await Promise.all(
      selectors.map(async (selector) => {
        const attribute = async (name: string) => {
          const arg = { selector, kind: 'attribute', name } as const;
          const reply = await callEngine(tabId, frameId, 'read', arg).catch(() => undefined);
          return reply?.s === 'ok' ? String(reply.v ?? '') : '';
        };
        const child = children.get(selector);
        if (child === undefined) {
          unread.push(await attribute('src'));
          return [];
        }
        const [name, inside] = await Promise.all([
          attribute('name'),
          callEngine(
            tabId,
            child,
            'read',
            { selector: all, kind: 'count' },
            SINGLE_LOOKUP_MS,
          ).catch(() => undefined),
        ]);
        const frame = { url: urls.get(child) ?? '', name, selector: prefix + selector };
        const nested = inside?.s === 'ok' ? (inside.v as number) : 0;
        return [frame, ...(await visit(child, prefix + selector + ENTER, nested))];
      }),
    );
    return lists.flat();
  };
  const { value } = await runEngine<number, 'read'>(
    ctx,
    'read',
    { selector: all, kind: 'count' },
    'frames',
  );
  return { frames: (await visit(0, '', value)).slice(0, MAX_LISTED_FRAMES), unread };
}

/** A frame and the iframe elements that lead to it. */
export type FramePlace = Pick<FrameTarget, 'frameId' | 'path'>;

/**
 * Find the frames behind the iframe refs of a snapshot and remember how to reach them. All refs of a
 * document are looked up together, because every lookup has to ask all of its iframes.
 * @param tabId Tab id.
 * @param parent Frame the refs belong to and how it was reached.
 * @param refs Refs of iframe elements.
 * @returns The child frames by ref. Those that cannot be read now are missing.
 */
export async function framesOfRefs(
  tabId: number,
  parent: FramePlace,
  refs: string[],
): Promise<Map<string, FramePlace>> {
  const selectors = refs.map((ref) => `aria-ref=${ref}`);
  const elements = await frameElements(tabId, parent.frameId, selectors);
  const children = await matchFrames(tabId, parent.frameId, elements, SINGLE_LOOKUP_MS);
  const found = new Map<string, FramePlace>();
  refs.forEach((ref, i) => {
    const selector = selectors[i];
    const frameId = children.get(selector);
    if (frameId === undefined) return;
    const path = [...parent.path, { frameId: parent.frameId, selector }];
    refPaths.set(`${tabId}:${frameId}`, path);
    found.set(ref, { frameId, path });
  });
  return found;
}

/**
 * Help with a selector that matched nothing in an iframe. Pages built from parts may run the code of
 * a part in a hidden iframe and draw what it makes in the page. Scripts in that iframe see it, because
 * its `document` leads to the page, but locators do not.
 * @param tabId Tab id.
 * @param selector The part of the selector for the document in the iframe.
 * @returns Text to append to the error; empty when it does not match in the page either.
 */
async function explainOutside(tabId: number, selector: string): Promise<string> {
  const reply = await callEngine(tabId, 0, 'read', { selector, kind: 'count' }, LOOKUP_MS);
  if (reply.s !== 'ok' || !reply.v) return '';
  const found = reply.v === 1 ? '1 element matches' : `${reply.v} elements match`;
  return `\nIt is not in this iframe, but ${found} in the page itself. Pages built from parts draw there what the code in an iframe makes: use page.locator(…) instead of the frame`;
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
    if (chunks.length > 1) return await explainOutside(tabId, stringifySelector(chunks.at(-1)!));
    const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
    // All at once, because each one that does not answer takes the full time.
    const matches = await Promise.all(
      frames
        .filter(({ parentFrameId }) => parentFrameId === 0)
        .slice(0, MAX_LISTED_FRAMES)
        .map(async (frame) => {
          const arg = { selector, kind: 'count' } as const;
          const asking = callEngine(tabId, frame.frameId, 'read', arg, LOOKUP_MS);
          const reply = await asking.catch(() => undefined);
          return reply?.s === 'ok' && reply.v ? frame : undefined;
        }),
    );
    const holder = matches.find((frame) => frame !== undefined);
    if (holder) {
      const path = new URL(holder.url).pathname;
      const iframe = path.length > 1 ? `iframe[src*="${path}"]` : 'iframe';
      return `\nIt exists inside an iframe: page.frameLocator('${iframe}').locator(…)`;
    }
    const reply = await callEngine(tabId, 0, 'suggest', { selector });
    if (reply.s !== 'ok') return '';
    const { inside, locators } = reply.v as Suggestions;
    const head = inside ? `What is in ${inside} instead` : 'Similar elements';
    return locators.length ? `\n${head}:\n${locators.map((s) => `  ${s}`).join('\n')}` : '';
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
    const resolving = resolveOnce(ctx.tabId, arg.selector);
    const resolved = await waiting(ctx, 'the iframe to answer', resolving);
    if (!resolved.done) return resolved;
    const target = resolved.value;
    const asking = callEngine(ctx.tabId, target.frameId, op, {
      ...arg,
      selector: target.selector,
      script: ctx.script,
    });
    const reply = await waiting(ctx, 'the page to answer', asking);
    if (reply.s === 'wait' && reply.why === NO_ANSWER && CHANGING.has(op)) {
      throw new ToolError(
        `${what}: ${NO_ANSWER}, and this may still happen later. Look at the page before you repeat it.`,
      );
    }
    missing = reply.s === 'wait' && reply.idleMs !== undefined;
    // An iframe that is gone does not come back: another one in its place has another number.
    const isGone = missing || (reply.s === 'wait' && /No frame with id/.test(reply.why));
    if (isGone && target.selector.startsWith('aria-ref=')) {
      throw new ToolError(`${what}: this ref is gone from the page. Take a new snapshot.`);
    }
    const result = toAttempt<T>(reply, what);
    if (result.done) return { done: true, value: { value: result.value, target } };
    if (reply.s === 'wait' && reply.version !== undefined)
      result.changed = (ms) => nextChange(ctx.tabId, target.frameId, reply.version, ms);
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
 * Convert a point inside a frame to main-frame viewport coordinates, scrolling to it where it is
 * out of sight and checking that nothing covers the iframes on the way.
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
      await callEngine(tabId, frameId, 'frameOrigin', { selector, reveal: result }),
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
