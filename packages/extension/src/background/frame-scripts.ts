/**
 * Running script code inside iframes, also those of other sites. Chrome keeps such iframes in
 * processes of their own, each with its own protocol session below that of the tab.
 */
import { evaluationResult } from './actions';
import { untilAborted } from './clock';
import { hold, listen, release, send } from './debugger';
import { callEngine, type OperationContext } from './engine-client';
import { messageOf, ToolError } from './errors';
import { waiting } from './steps';

/** Time a nested iframe gets to show up after its parent was attached. */
const ATTACH_MS = 50;
/** Error of a script whose iframe goes away, for example because the script clicked a link in it. */
const FRAME_LEFT =
  'The iframe was removed or went to another page while the script ran in it. What the script did before still counts.';

/** What Chrome says about the same when the iframe is in the process of the page. */
const CONTEXT_GONE = /context was destroyed|navigated or closed|cannot find context/i;

/** Something in the page that the protocol can work with. */
export interface RemoteElement {
  objectId: string;
  /** Session of the iframe's process; undefined for the process of the tab. */
  sessionId?: string;
}

/**
 * Find the element that carries a mark, in any document of one process.
 * @param tabId Tab whose connection the caller holds.
 * @param token Value of the element's `data-mcp-mark`.
 * @param sessionId Session of the process.
 * @returns The element, or undefined when it is not in this process.
 */
async function findIn(
  tabId: number,
  token: string,
  sessionId?: string,
): Promise<RemoteElement | undefined> {
  const dom = (method: string, params: object = {}) =>
    send(tabId, `DOM.${method}`, params, sessionId);
  await dom('enable');
  try {
    // The search refuses to work before the document was requested.
    await dom('getDocument', { depth: 0 });
    const { searchId, resultCount } = await dom('performSearch', { query: token });
    if (!resultCount) return undefined;
    const { nodeIds } = await dom('getSearchResults', { searchId, fromIndex: 0, toIndex: 1 });
    const { object } = await dom('resolveNode', { nodeId: nodeIds[0] });
    return object?.objectId ? { objectId: object.objectId, sessionId } : undefined;
  } finally {
    await dom('disable').catch(() => undefined);
  }
}

/**
 * Give the marked element of any frame to a function. Sessions of other processes exist only while
 * the function runs.
 * @param tabId Target tab.
 * @param token Value of the element's `data-mcp-mark`.
 * @param use Receives the element.
 * @param signal Abort signal of the current run; ends the waiting for a frame that does not answer.
 * @returns What `use` returns; rejects when no frame has the element, and when the frame goes away
 *   while `use` runs.
 */
export async function withMarked<T>(
  tabId: number,
  token: string,
  use: (element: RemoteElement) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  await hold(tabId, 'frames');
  const attached: string[] = [];
  /** The session through which each session was reached; undefined for that of the tab. */
  const parents = new Map<string, string | undefined>();
  /** Session that `use` works in. */
  let current: string | undefined;
  let onLeft!: (error: Error) => void;
  const left = new Promise<never>((_, reject) => (onLeft = reject));
  left.catch(() => undefined);
  const stopListening = listen(tabId, (method, params, parent) => {
    if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'iframe') {
      attached.push(params.sessionId);
      parents.set(params.sessionId, parent);
    } else if (method === 'Target.detachedFromTarget') {
      // Chrome never answers commands of a session that is gone, or is below one that is gone.
      for (let session = current; session; session = parents.get(session))
        if (session === params.sessionId) onLeft(new ToolError(FRAME_LEFT));
    }
  });
  const autoAttach = (enabled: boolean, sessionId?: string) =>
    send(
      tabId,
      'Target.setAutoAttach',
      { autoAttach: enabled, waitForDebuggerOnStart: false, flatten: true },
      sessionId,
    );
  let looked = false;
  const work = async (): Promise<T> => {
    const own = await findIn(tabId, token);
    if (own) return await use(own);
    looked = true;
    try {
      await autoAttach(true);
    } catch {
      throw new ToolError('Scripts in iframes of other sites need Chrome 125 or later.');
    }
    // The list grows while nested iframes are attached.
    for (let i = 0; ; i += 1) {
      if (i >= attached.length) await new Promise((resolve) => setTimeout(resolve, ATTACH_MS));
      if (i >= attached.length) break;
      const found = await findIn(tabId, token, attached[i]).catch(() => undefined);
      if (found) {
        current = attached[i];
        return await Promise.race([use(found), left]);
      }
      await autoAttach(true, attached[i]).catch(() => undefined);
    }
    throw new ToolError('The iframe was replaced while the script looked at it. Try again.');
  };
  try {
    return await untilAborted(work(), signal);
  } finally {
    stopListening();
    if (looked) await autoAttach(false).catch(() => undefined);
    release(tabId, 'frames');
  }
}

/**
 * Call page code in a frame, in the frame's own JavaScript world.
 * @param ctx Tab, timeout and abort signal.
 * @param frameId Chrome frame id.
 * @param expression Expression to evaluate; `window` and `document` are those of the frame.
 * @param use Receives the protocol response and the session it came from.
 * @param byValue Whether the result comes as JSON; otherwise it stays in the page.
 */
export async function callInFrame<T>(
  ctx: OperationContext,
  frameId: number,
  expression: string,
  use: (response: any, sessionId?: string) => T | Promise<T>,
  byValue = true,
): Promise<T> {
  // The root element leads to the frame's world, which has no name of its own in the protocol.
  const token = crypto.randomUUID();
  const reply = await callEngine(ctx.tabId, frameId, 'mark', {
    selector: 'html >> nth=0',
    token,
  });
  if (reply.s !== 'ok') throw new ToolError('The iframe is not ready for scripts. Try again.');
  const functionDeclaration = `function () { this.removeAttribute('data-mcp-mark'); return (${expression}); }`;
  const running = withMarked(
    ctx.tabId,
    token,
    async ({ objectId, sessionId }) => {
      const response = await send(
        ctx.tabId,
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration,
          awaitPromise: true,
          returnByValue: byValue,
          userGesture: true,
        },
        sessionId,
      ).catch((error: unknown) => {
        throw CONTEXT_GONE.test(messageOf(error)) ? new ToolError(FRAME_LEFT) : error;
      });
      return use(response, sessionId);
    },
    ctx.signal,
  );
  return waiting(ctx, 'the script in the iframe to end', running);
}

/**
 * Evaluate an expression in a frame.
 * @param ctx Tab, timeout and abort signal.
 * @param frameId Chrome frame id.
 * @param expression Expression; a promise is awaited.
 * @returns JSON-serializable result; page exceptions become ToolError.
 */
export function evaluateInFrame(
  ctx: OperationContext,
  frameId: number,
  expression: string,
): Promise<unknown> {
  return callInFrame(ctx, frameId, expression, (response) => evaluationResult(response));
}
