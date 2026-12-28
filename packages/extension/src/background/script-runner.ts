/**
 * Runs scripts in the sandbox page and serves their page API calls.
 *
 * Scripts run in a sandboxed page inside the offscreen document, one worker per MCP session, so
 * `state` survives between calls and a hung script can be terminated. They have no extension APIs
 * and no network; everything goes through `pageMethods`.
 *
 * Scripts of different sessions run at the same time, but never on the same tab: they would take
 * the focus from each other and mix up what they type.
 */
import { RUN_LIMITS, type ToolResult } from '@mcp-chrome-pro/protocol';
import { activate, hold, release } from './debugger';
import { answerDialogs } from './dialogs';
import { DebuggerUnavailableError, messageOf, ToolError } from './errors';
import { refusePrivateUrl } from './private-pages';
import { startUse } from './tab-use';
import { requireTab } from './tabs';
import { watchTraffic } from './traffic';
import { takeTurn } from './turns';
import {
  anyTabMethods,
  pageInfo,
  pageMethods,
  readOnlyMethods,
  type PageInfo,
  type Run,
} from './page-api';

const OFFSCREEN_URL = 'offscreen.html';
const MAX_OUTPUT_CHARS = 30_000;
/** Time a script gets to finish after its calls were aborted, before its worker is terminated. */
const GRACE_MS = 300;
/** Time that calls a script did not await get to finish before the next script may use the tab. */
const LEFTOVER_MS = 1000;

/** Error of scripts whose client is no longer there to read it. */
const CLIENT_GONE = 'The client disconnected.';

/** Fixed waiting above which the result suggests a faster way. */
const SLEEP_HINT_MS = 1000;

/** Messages to the sandbox. */
export type ToSandbox =
  | { type: 'run'; session: string; runId: number; code: string; page: PageInfo }
  | { type: 'reply'; session: string; id: number; value?: unknown; error?: string; url?: string }
  | { type: 'kill'; session: string };

/** Messages from the sandbox. */
export type FromSandbox =
  | {
      type: 'call';
      session: string;
      runId: number;
      id: number;
      tabId: number;
      method: string;
      args: unknown[];
    }
  | { type: 'log'; session: string; runId: number; text: string }
  | { type: 'done'; session: string; runId: number; output?: string; error?: string };

interface ActiveRun extends Run {
  runId: number;
  logs: string[];
  /** Page calls that have not been answered yet. */
  calls: Set<Promise<void>>;
  finish: (result: { output?: string; error?: string }) => void;
  /** Break the run off, wherever it is. */
  stop: (reason: string) => void;
}

/** Finds the tab a script starts on, when it is its turn. */
export type PickTab = () => Promise<{ tab: chrome.tabs.Tab & { id: number }; note?: string }>;

const activeRuns = new Map<string, ActiveRun>();
const queues = new Map<string, Promise<unknown>>();
let lastRunId = 0;
let port: Promise<chrome.runtime.Port> | undefined;

/**
 * Open the offscreen document and a port to it. The document is created once and reused.
 * @returns The connected port.
 */
function connect(): Promise<chrome.runtime.Port> {
  port ??= (async () => {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType],
    });
    if (!existing.length) {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: ['IFRAME_SCRIPTING' as chrome.offscreen.Reason],
        justification: 'Runs automation scripts in a sandboxed page',
      });
    }
    const connection = chrome.runtime.connect({ name: 'sandbox' });
    connection.onMessage.addListener((message: FromSandbox) => void receive(connection, message));
    connection.onDisconnect.addListener(() => {
      port = undefined;
      for (const run of activeRuns.values())
        run.finish({ error: 'The script sandbox closed unexpectedly.' });
    });
    return connection;
  })();
  port.catch(() => (port = undefined));
  return port;
}

/**
 * Handle one message from the sandbox.
 * @param connection Port to answer on.
 * @param message Call, log line or final result.
 */
async function receive(connection: chrome.runtime.Port, message: FromSandbox): Promise<void> {
  const run = activeRuns.get(message.session);
  // Leftovers of an earlier run, e.g. promises the script did not await.
  if (!run || run.runId !== message.runId) return;
  if (message.type === 'log') run.logs.push(message.text);
  else if (message.type === 'done') run.finish(message);
  else {
    const call = answer(connection, run, message);
    run.calls.add(call);
    await call;
    run.calls.delete(call);
  }
}

/**
 * Do what a script asked for and send it the result.
 * @param connection Port to answer on.
 * @param run Run the call belongs to.
 * @param message Method, tab and arguments.
 * @returns Resolves when the answer was sent; never rejects, because errors are answers, too.
 */
async function answer(
  connection: chrome.runtime.Port,
  run: ActiveRun,
  message: Extract<FromSandbox, { type: 'call' }>,
): Promise<void> {
  const { session, id, tabId, method, args } = message;
  const reply = (rest: { value?: unknown; error?: string; url?: string }) =>
    connection.postMessage({ type: 'reply', session, id, ...rest } satisfies ToSandbox);
  try {
    run.signal.throwIfAborted();
    const handler = Object.hasOwn(pageMethods, method) ? pageMethods[method] : undefined;
    if (!handler) throw new ToolError(`Unknown method ${method}`);
    // Looked up for every call, because the user may navigate the tab while the script runs.
    if (!anyTabMethods.has(method)) refusePrivateUrl((await requireTab(tabId)).url);
    if (!readOnlyMethods.has(method)) await activate(tabId);
    // Omitted arguments arrive as null; turn them back so parameter defaults apply.
    reply({ value: (await handler(run, tabId, ...args.map((arg) => arg ?? undefined))) ?? null });
  } catch (error) {
    reply({ error: messageOf(error) });
  }
}

/**
 * Run a script for a session. Scripts of one session run one after another; scripts of several
 * sessions wait for each other only when they use the same tab.
 * @param session MCP session id.
 * @param code Async function body.
 * @param pick Finds the tab that `page` starts on. Called when it is the script's turn, so that it
 *   does not navigate a tab that an earlier script of the session still works on.
 * @param timeoutMs Time limit; the worker is terminated when a script ignores it.
 * @returns MCP result with logs, the returned value and attached screenshots.
 */
export function runScript(
  session: string,
  code: string,
  pick: PickTab,
  timeoutMs: number,
): Promise<ToolResult> {
  const previous = queues.get(session) ?? Promise.resolve();
  const current = previous.then(() => {
    // The session ended while this script waited, so nobody wants its result any more.
    if (!queues.has(session)) throw new ToolError(CLIENT_GONE);
    return execute(session, code, pick, timeoutMs);
  });
  queues.set(
    session,
    current.catch(() => undefined),
  );
  return current;
}

/**
 * Wait for the calls a finished script did not await, and stop those that take long.
 * @param run Finished run.
 * @param abort Aborts everything the run still does.
 */
async function finishLeftovers(run: ActiveRun, abort: AbortController): Promise<void> {
  const timer = setTimeout(
    () => abort.abort(new ToolError('The script has already ended')),
    LEFTOVER_MS,
  );
  await Promise.all(run.calls);
  clearTimeout(timer);
}

/**
 * Run one script now, or as soon as no other session's script uses its tab.
 * @param session MCP session id.
 * @param code Async function body.
 * @param pick Finds the tab that `page` starts on.
 * @param timeoutMs Time limit, counted from when the script starts.
 */
async function execute(
  session: string,
  code: string,
  pick: PickTab,
  timeoutMs: number,
): Promise<ToolResult> {
  const connection = await connect();
  const abort = new AbortController();
  const cleanups = new Map<number, () => void>();
  const deferred: (() => void)[] = [];
  /** Tabs this run has to itself, or waits for. */
  const turns = new Map<number, Promise<boolean>>();
  const endTurns: (() => void)[] = [];
  /**
   * Get a tab for this run alone, once.
   * @param tabId Tab id.
   * @returns Whether another script had to finish first.
   */
  const reserve = async (tabId: number): Promise<boolean> => {
    const busy = `Another client's script has been using tab ${tabId} for ${RUN_LIMITS.queueMs / 1000}s, so nothing was done there. Try again later, or open a tab of your own with newTab: true.`;
    const { waited, end } = await takeTurn(`tab ${tabId}`, busy, abort.signal);
    const endUse = startUse(session, tabId);
    endTurns.push(end, endUse);
    return waited;
  };
  let finish!: ActiveRun['finish'];
  const finished = new Promise<{ output?: string; error?: string }>(
    (resolve) => (finish = resolve),
  );
  const run: ActiveRun = {
    runId: ++lastRunId,
    session,
    signal: abort.signal,
    images: [],
    notes: [],
    dialogs: [],
    logs: [],
    calls: new Set(),
    slept: 0,
    defer: (cleanup) => void deferred.push(cleanup),
    finish,
    stop(reason) {
      abort.abort(new ToolError(reason));
      finish({ error: reason });
    },
    async useTab(tabId) {
      let turn = turns.get(tabId);
      if (!turn) {
        turn = reserve(tabId);
        turns.set(tabId, turn);
        turn.catch(() => turns.delete(tabId));
      }
      await turn;
      if (cleanups.has(tabId)) return;
      cleanups.set(tabId, () => undefined);
      try {
        await hold(tabId, 'run');
      } catch (error) {
        cleanups.delete(tabId);
        // Reading and DOM-event fallbacks still work without the debugger.
        if (!(error instanceof DebuggerUnavailableError)) throw error;
        run.notes.push(`Note: ${error.message} Using simulated input.`);
        return;
      }
      const stop = answerDialogs(
        tabId,
        () => run.dialogPolicy,
        (dialog) => {
          run.dialogs.push(dialog);
          run.notes.push(`Note: ${dialog.type} dialog "${dialog.message}" was ${dialog.action}ed.`);
        },
      );
      cleanups.set(tabId, () => {
        stop();
        release(tabId, 'run');
      });
      // Tells a missing element on a loading page from one that will never come.
      deferred.push(await watchTraffic(tabId, 'run-traffic'));
    },
  };
  /** Stop the script when its time is up, first gently and then by terminating its worker. */
  const onTimeout = () => {
    abort.abort(new ToolError(`The script reached its time limit of ${timeoutMs}ms`));
    setTimeout(() => {
      if (activeRuns.get(session) !== run) return;
      connection.postMessage({ type: 'kill', session } satisfies ToSandbox);
      finish({
        error: `The script did not stop within its time limit of ${timeoutMs}ms and was terminated; \`state\` was reset.`,
      });
    }, GRACE_MS);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;

  activeRuns.set(session, run);
  try {
    const { tab: picked, note } = await pick();
    if (note) run.notes.push(note);
    await run.useTab(picked.id);
    // The script that was there before may have navigated or closed the tab.
    const tab = (await turns.get(picked.id)) ? await requireTab(picked.id) : picked;
    timer = setTimeout(onTimeout, timeoutMs);
    connection.postMessage({
      type: 'run',
      session,
      runId: run.runId,
      code,
      page: pageInfo(tab),
    } satisfies ToSandbox);
    const result = await finished;
    return await format(run, tab.id, result);
  } finally {
    clearTimeout(timer);
    activeRuns.delete(session);
    deferred.forEach((cleanup) => cleanup());
    cleanups.forEach((cleanup) => cleanup());
    // The result does not wait for this, only the next script on these tabs does.
    void finishLeftovers(run, abort).then(() => endTurns.forEach((end) => end()));
  }
}

/**
 * Build the tool result: where the script ended up, its logs, and its value or error.
 * @param run Finished run.
 * @param tabId Tab the script started on.
 * @param result Output or error from the sandbox.
 */
async function format(
  run: ActiveRun,
  tabId: number,
  result: { output?: string; error?: string },
): Promise<ToolResult> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const lines = [
    tab ? `[tab ${tabId}] ${tab.title} ${tab.url}` : `[tab ${tabId}] closed`,
    ...run.notes,
    ...(run.slept >= SLEEP_HINT_MS
      ? [
          `Note: ${run.slept / 1000}s went into waitForTimeout. page.waitForResponse() and locator.waitFor() return as soon as the result is there.`,
        ]
      : []),
    ...run.logs,
    ...(result.error !== undefined ? [`Error: ${result.error}`] : []),
    ...(result.output !== undefined ? [`=> ${result.output}`] : []),
  ];
  let text = lines.join('\n');
  if (text.length > MAX_OUTPUT_CHARS) {
    text = `${text.slice(0, MAX_OUTPUT_CHARS)}\n… ${text.length - MAX_OUTPUT_CHARS} more characters; return less data.`;
  }
  return { content: [{ type: 'text', text }, ...run.images], isError: result.error !== undefined };
}

/**
 * Destroy the sandbox of a session that ended, stop its script and drop those that wait.
 * @param session MCP session id.
 */
export async function closeSandbox(session: string): Promise<void> {
  queues.delete(session);
  activeRuns.get(session)?.stop(CLIENT_GONE);
  if (port) (await port).postMessage({ type: 'kill', session } satisfies ToSandbox);
}

/** Create the offscreen document early, so the first script does not wait for it. */
export function warmUp(): void {
  connect().catch(() => undefined);
}
