/**
 * Running script code inside iframes, also those of other sites. Chrome keeps such iframes in
 * processes of their own, each with its own protocol session below that of the tab.
 */
import { evaluationResult } from './actions';
import { markAttribute } from '@mcp-chrome-pro/engine/marks';
import { untilAborted, within } from './clock';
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

/** Longest time to wait for others that work with nodes. They may be stuck in a hung page. */
const NODES_BUSY_MS = 2000;
/** The last work with nodes of each process, by tab and session. */
const nodeWork = new Map<string, Promise<unknown>>();

/**
 * Work with the nodes of a process. Whoever does so one by one, because the numbers of nodes and the
 * results of searches are lost when somebody else asks for the document or switches the domain off.
 * @param tabId Tab whose connection the caller holds.
 * @param sessionId Session of the process; undefined for that of the tab.
 * @param work Commands of the domain `DOM`, which is on, with the document requested.
 * @returns The result of `work`.
 */
export async function withNodes<T>(
  tabId: number,
  sessionId: string | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const key = `${tabId}:${sessionId ?? ''}`;
  const before = nodeWork.get(key);
  const dom = (method: string, params: object = {}) =>
    send(tabId, `DOM.${method}`, params, sessionId);
  const run = async () => {
    if (before) await within(before, NODES_BUSY_MS, undefined);
    await dom('enable');
    try {
      await dom('getDocument', { depth: 0 });
      return await work();
    } finally {
      await dom('disable').catch(() => undefined);
    }
  };
  const mine = run();
  const settled = mine.then(
    () => undefined,
    () => undefined,
  );
  nodeWork.set(key, settled);
  void settled.then(() => nodeWork.get(key) === settled && nodeWork.delete(key));
  return mine;
}

/**
 * Find the elements that carry a mark, in any document of one process.
 * @param tabId Tab whose connection the caller holds.
 * @param token Token of the mark, see `markAttribute`.
 * @param sessionId Session of the process.
 * @returns The elements in the order of the document; none when they are not in this process.
 */
async function findIn(tabId: number, token: string, sessionId?: string): Promise<RemoteElement[]> {
  const dom = (method: string, params: object = {}) =>
    send(tabId, `DOM.${method}`, params, sessionId);
  return withNodes(tabId, sessionId, async () => {
    const { searchId, resultCount } = await dom('performSearch', { query: token });
    if (!resultCount) return [];
    const range = { fromIndex: 0, toIndex: resultCount };
    const { nodeIds } = await dom('getSearchResults', { searchId, ...range });
    const found = await Promise.all(
      nodeIds.map((nodeId: number) => dom('resolveNode', { nodeId }).catch(() => undefined)),
    );
    return found.flatMap((node) =>
      node?.object?.objectId ? [{ objectId: node.object.objectId, sessionId }] : [],
    );
  });
}

/** Connections to the iframes of a tab that are in processes of their own. */
interface FrameSessions {
  /** How many work with them. They end with the last one. */
  users: number;
  /** Sessions in the order in which Chrome told of them; the list grows while iframes are found. */
  found: string[];
  /** The session through which each one was reached; undefined for that of the tab. */
  parents: Map<string, string | undefined>;
  /** Called with a session that has ended. */
  onEnd: Set<(session: string) => void>;
  /** Resolves when Chrome connects to iframes; rejects when it cannot. */
  ready: Promise<unknown>;
  stopListening: () => void;
}

/** By tab. Several calls share them, because Chrome ends all of a tab's at once. */
const frameSessions = new Map<number, FrameSessions>();

/** Let Chrome connect to the iframes below a session, or end the connections. */
const autoAttach = (tabId: number, enabled: boolean, sessionId?: string) =>
  send(
    tabId,
    'Target.setAutoAttach',
    { autoAttach: enabled, waitForDebuggerOnStart: false, flatten: true },
    sessionId,
  );

/**
 * Get the connections to the iframes of a tab. Every call needs a matching `leaveFrames`.
 * @param tabId Tab whose connection the caller holds.
 */
function useFrames(tabId: number): FrameSessions {
  let sessions = frameSessions.get(tabId);
  if (!sessions) {
    const created: FrameSessions = {
      users: 0,
      found: [],
      parents: new Map(),
      onEnd: new Set(),
      stopListening: listen(tabId, (method, params, parent) => {
        if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'iframe') {
          created.found.push(params.sessionId);
          created.parents.set(params.sessionId, parent);
        } else if (method === 'Target.detachedFromTarget')
          [...created.onEnd].forEach((tell) => tell(params.sessionId));
      }),
      ready: autoAttach(tabId, true),
    };
    created.ready.catch(() => undefined);
    sessions = created;
    frameSessions.set(tabId, sessions);
  }
  sessions.users += 1;
  return sessions;
}

/** Give the connections back; the last one to do so ends them. */
async function leaveFrames(tabId: number, sessions: FrameSessions): Promise<void> {
  sessions.users -= 1;
  if (sessions.users) return;
  frameSessions.delete(tabId);
  sessions.stopListening();
  await autoAttach(tabId, false).catch(() => undefined);
}

/**
 * Give the marked elements of any frame to a function. Sessions of other processes exist only while
 * such functions run.
 * @param tabId Target tab.
 * @param token Token of the mark, see `markAttribute`.
 * @param use Receives the first element, and all of them.
 * @param signal Abort signal of the current run; ends the waiting for a frame that does not answer.
 * @returns What `use` returns; rejects when no frame has the element, and when the frame goes away
 *   while `use` runs.
 */
export async function withMarked<T>(
  tabId: number,
  token: string,
  use: (element: RemoteElement, all: RemoteElement[]) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  await hold(tabId, 'frames');
  let sessions: FrameSessions | undefined;
  /** Session that `use` works in. */
  let current: string | undefined;
  let onLeft!: (error: Error) => void;
  const left = new Promise<never>((_, reject) => (onLeft = reject));
  left.catch(() => undefined);
  const onEnd = (ended: string) => {
    // Chrome never answers commands of a session that is gone, or is below one that is gone.
    for (let session = current; session; session = sessions?.parents.get(session))
      if (session === ended) onLeft(new ToolError(FRAME_LEFT));
  };
  const work = async (): Promise<T> => {
    const own = await findIn(tabId, token);
    if (own.length) return await use(own[0], own);
    // Nobody would give them back after an abort.
    signal?.throwIfAborted();
    sessions = useFrames(tabId);
    sessions.onEnd.add(onEnd);
    const { found, ready } = sessions;
    try {
      await ready;
    } catch {
      throw new ToolError('Scripts in iframes of other sites need Chrome 125 or later.');
    }
    // The list grows while nested iframes are attached.
    for (let i = 0; ; i += 1) {
      if (i >= found.length) await new Promise((resolve) => setTimeout(resolve, ATTACH_MS));
      if (i >= found.length) break;
      const elements = await findIn(tabId, token, found[i]).catch(() => []);
      if (elements.length) {
        current = found[i];
        return await Promise.race([use(elements[0], elements), left]);
      }
      await autoAttach(tabId, true, found[i]).catch(() => undefined);
    }
    throw new ToolError('The iframe was replaced while the script looked at it. Try again.');
  };
  try {
    return await untilAborted(work(), signal);
  } finally {
    if (sessions) {
      sessions.onEnd.delete(onEnd);
      await leaveFrames(tabId, sessions);
    }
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
  const functionDeclaration = `function () { this.removeAttribute('${markAttribute(token)}'); return (${expression}); }`;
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
