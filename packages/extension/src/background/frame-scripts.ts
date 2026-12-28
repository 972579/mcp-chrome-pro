/**
 * Running script code inside iframes, also those of other sites. Chrome keeps such iframes in
 * processes of their own, each with its own protocol session below that of the tab.
 */
import { evaluationResult, untilAborted } from './actions';
import { hold, listen, release, send } from './debugger';
import { callEngine, type OperationContext } from './engine-client';
import { ToolError } from './errors';

/** Time a nested iframe gets to show up after its parent was attached. */
const ATTACH_MS = 50;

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
 * @returns What `use` returns; rejects when no frame has the element.
 */
export async function withMarked<T>(
  tabId: number,
  token: string,
  use: (element: RemoteElement) => Promise<T>,
): Promise<T> {
  await hold(tabId, 'frames');
  const attached: string[] = [];
  const stopListening = listen(tabId, (method, params) => {
    if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'iframe')
      attached.push(params.sessionId);
  });
  const autoAttach = (enabled: boolean, sessionId?: string) =>
    send(
      tabId,
      'Target.setAutoAttach',
      { autoAttach: enabled, waitForDebuggerOnStart: false, flatten: true },
      sessionId,
    );
  let looked = false;
  try {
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
      if (found) return await use(found);
      await autoAttach(true, attached[i]).catch(() => undefined);
    }
    throw new ToolError('The iframe was replaced while the script looked at it. Try again.');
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
  const reply = await callEngine(ctx.tabId, frameId, 'mark', { selector: 'html', token });
  if (reply.s !== 'ok') throw new ToolError('The iframe is not ready for scripts. Try again.');
  return withMarked(ctx.tabId, token, async ({ objectId, sessionId }) => {
    const call = send(
      ctx.tabId,
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: `function () { this.removeAttribute('data-mcp-mark'); return (${expression}); }`,
        awaitPromise: true,
        returnByValue: byValue,
        userGesture: true,
      },
      sessionId,
    );
    return use(await untilAborted(call, ctx.signal), sessionId);
  });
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
