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
import { untilAborted, within } from './clock';
import { activate, hold, onUserCancel, refuseCancelled, release } from './debugger';
import { answerDialogs, type DialogDecision, type OpenDialog } from './dialogs';
import { DebuggerUnavailableError, messageOf, ToolError } from './errors';
import { watchPopups } from './files';
import { isNews, noteTold } from './hints';
import { fitOutput } from './output';
import { refusePrivateUrl } from './private-pages';
import { redactUrl } from './redact';
import { CANCELLED, STOPPED, type Progress, type ScriptControl } from './running-scripts';
import { ScriptEvents } from './script-events';
import { Steps, type Step, type Timings } from './steps';
import { busyMessage, startUse } from './tab-use';
import {
  isStillThere,
  pageInfo,
  rememberTab,
  requireTab,
  type FoundTab,
  type PageInfo,
} from './tabs';
import { slowRequests, watchTraffic } from './traffic';
import { takeTurn } from './turns';
import {
  anyTabMethods,
  mayNavigate,
  noteUnread,
  pageMethods,
  readOnlyMethods,
  tablessMethods,
  type Run,
} from './page-api';

const OFFSCREEN_URL = 'offscreen.html';
/** Time a script gets to finish after its calls were aborted, before its worker is terminated. */
const GRACE_MS = 300;
/** Time that calls a script did not await get to finish before they are stopped. */
const LEFTOVER_MS = 1000;
/**
 * Time for calls to end after they were aborted. One that takes longer is stuck in a page that does
 * not answer, perhaps for ever, and the tab must not stay reserved for it.
 */
const STUCK_MS = 1000;

/** Error of scripts whose client is no longer there to read it. */
const CLIENT_GONE = 'The client disconnected.';

/**
 * A script that works on several tabs at the same time may go on with one that it has used this
 * short time ago: between two calls it is not known what the next one will be.
 */
const IDLE_MS = 100;

/** Console output that a client sees at most while the script runs. The result will have all of it. */
const MAX_PROGRESS_LOG_CHARS = 1000;
/** Said about steps of a script that did not end by itself. */
const DONE_BEFORE = 'Done before that, so do not simply repeat it';

/** Fixed waiting above which the result suggests a faster way. */
const SLEEP_HINT_MS = 1000;

/** Most tabs that a result names because the page has opened them, and most characters of an address. */
const MAX_OPENED = 5;
const MAX_OPENED_URL = 300;

/** Beginnings that scripts share from this length on are worth a hint. */
const REPEAT_HINT_CHARS = 400;
/** Scripts of a session that new ones are compared with. */
const REMEMBERED_SCRIPTS = 10;

/** Latest scripts by session; undefined once the session has had the hint. */
const scripts = new Map<string, string[] | undefined>();

/**
 * Compare a script with the earlier ones of its session, and remember it.
 * @param session MCP session id.
 * @param code The script.
 * @returns The length of the longest beginning they share, once per session and only when it is
 *   worth a hint.
 */
export function noteRepeats(session: string, code: string): number | undefined {
  if (scripts.has(session) && !scripts.get(session)) return undefined;
  const earlier = scripts.get(session) ?? [];
  const shared = (other: string) => {
    let length = 0;
    while (length < code.length && code[length] === other[length]) length += 1;
    return length;
  };
  const longest = Math.max(0, ...earlier.map(shared));
  const isWorthIt = longest >= REPEAT_HINT_CHARS;
  scripts.set(session, isWorthIt ? undefined : [...earlier, code].slice(-REMEMBERED_SCRIPTS));
  return isWorthIt ? longest : undefined;
}

/**
 * Hint at a way to shorter scripts. The example is no arrow function: programs that call the tool find
 * the value of a script by the first `=> ` of the result, and notes come before it.
 * @param length Number of repeated characters.
 * @returns The note for the result.
 */
const repeatHint = (length: number) =>
  `Note: the first ${length} characters of this script are those of an earlier one. \`state\` keeps functions, too: state.read = async function (page) { … }, then await state.read(page) in later runs.`;

/**
 * What the client has not been told about the last script that it gave up, by session. It cannot know
 * what the script had done, because nothing can be sent to it once it has closed the connection.
 */
const cutOffs = new Map<string, string>();

/**
 * Say what the pages of a script go on with after its end, so that the model can decide whether to
 * wait longer, to stop it in the page or to do something else.
 * @param tabIds Tabs of the script.
 * @param mainTab The one it started on, which needs no name.
 * @param verb Whether this is read now or later.
 * @returns Text without an end of line, to be put after a sentence; empty when they wait for nothing.
 */
function describeWaiting(
  tabIds: Iterable<number>,
  mainTab: number,
  verb: 'waits' | 'waited' = 'waits',
): string {
  return [...tabIds]
    .map((tabId) => ({ tabId, open: slowRequests(tabId) }))
    .filter(({ open }) => open.length)
    .map(({ tabId, open }) => {
      const page = tabId === mainTab ? 'The page' : `Tab ${tabId}`;
      return ` ${page} still ${verb} for the answer to:${open.map((line) => `\n  ${line}`).join('')}`;
    })
    .join('\n');
}

/**
 * Tell what a script is doing, for a client whose call ends before the script does.
 * @param run The script's run.
 * @param tabIds Its tabs.
 * @param mainTab The one it started on.
 * @returns The tab; the step it is in, what the pages wait for and what it has done; and its latest
 *   console output.
 */
async function describeProgress(
  run: ActiveRun,
  tabIds: Iterable<number>,
  mainTab: number,
): Promise<Progress> {
  const tab = await chrome.tabs.get(mainTab).catch(() => undefined);
  const step = run.steps.describe();
  const status = [
    `It has ${Math.max(Math.round((run.endsBy! - Date.now()) / 1000), 0)}s left.${step ? ` It was in ${step}.` : ''}`,
    describeWaiting(tabIds, mainTab).trimStart(),
    run.steps.describeFinished('Done so far'),
  ];
  return {
    heading: tab ? `[tab ${mainTab}] ${tab.title} ${tab.url}` : `[tab ${mainTab}] closed`,
    status: status.filter(Boolean).join('\n'),
    log: run.logs.join('\n').slice(-MAX_PROGRESS_LOG_CHARS),
  };
}

/** Messages to the sandbox. */
export type ToSandbox =
  | { type: 'run'; session: string; runId: number; code: string; page: PageInfo }
  /** Result of a page call. `url` is the address of the call's tab, when it may have changed. */
  | { type: 'reply'; session: string; id: number; value?: unknown; error?: string; url?: string }
  /** Something a script listens to happened. */
  | { type: 'event'; session: string; runId: number; listener: string; data: unknown }
  /** The run is being stopped, so waits inside the worker must end. */
  | { type: 'abort'; session: string; runId: number; reason: string }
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
  | ({ type: 'done'; session: string; runId: number } & Outcome);

/** How a script ended. A long `output` is cut in the worker; `outputLength` is its whole length. */
interface Outcome {
  output?: string;
  outputLength?: number;
  error?: string;
}

interface ActiveRun extends Run {
  runId: number;
  logs: string[];
  /** Work of page calls that has not ended. After an abort it can go on without its answer. */
  calls: Set<Promise<unknown>>;
  /** Number of these calls by tab, without those that open and list tabs. */
  busyTabs: Map<number, number>;
  /** When the last one ended, by tab. */
  usedAt: Map<number, number>;
  /** What the script is busy with, for the error about its time limit. */
  steps: Steps;
  /** Id its client can wait for it with; undefined while the first call does. */
  scriptId: () => string | undefined;
  /** When the script reaches its time limit; undefined until it starts. */
  endsBy?: number;
  /** Tabs that were opened from the pages of the script. */
  opened: Set<number>;
  /** Number of characters at the start that an earlier script had as well, if that is worth a hint. */
  repeats?: number;
  finish: (result: Outcome) => void;
  /** Break the run off, wherever it is, without waiting for its worker. */
  stop: (reason: string) => void;
  /** Stop the script, but give it a moment to end by itself, so that `state` stays. */
  halt: (reason: string) => void;
}

/**
 * Finds the tab a script starts on, when it is its turn. The signal ends the search; the time is when
 * the client sent the script, see `refuseCancelled`.
 */
export type PickTab = (signal: AbortSignal, sentAt: number) => Promise<FoundTab>;

/** A tab that a run has to itself, or waits for. */
interface TabTurn {
  /** Resolves when it is the run's turn, with whether another script had to finish first. */
  granted: Promise<boolean>;
  /** Number of calls of the run that wait for the tab or have it. */
  users: number;
  /** Let others have the tab. Calling it again does nothing. */
  end: () => void;
}

const activeRuns = new Map<string, ActiveRun>();
/** Error of scripts whose tab the user has taken back. */
const USER_CANCELLED =
  'The user pressed "Cancel" on Chrome\'s debugging bar, so the script was stopped. Ask them before you go on with this tab.';
onUserCancel((tabId) => {
  for (const run of activeRuns.values())
    if (run.hasTab(tabId) && !run.ended) run.halt(USER_CANCELLED);
});
/** Aborted when a session ends, so that its scripts that wait for their turn never start. */
const sessionEnds = new Map<string, AbortController>();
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
  if (!run || run.runId !== message.runId || run.ended) return;
  if (message.type === 'log') run.logs.push(message.text);
  else if (message.type === 'done') run.finish(message);
  else await answer(connection, run, message);
}

/**
 * Do what a script asked for.
 * @param run Run the call belongs to.
 * @param message Method, tab and arguments.
 * @param step The same call in `run.steps`.
 * @returns The method's result; rejects with an error for the script.
 */
async function perform(
  run: ActiveRun,
  { tabId, method, args }: Extract<FromSandbox, { type: 'call' }>,
  step: Step,
): Promise<unknown> {
  run.signal.throwIfAborted();
  const handler = Object.hasOwn(pageMethods, method) ? pageMethods[method] : undefined;
  if (!handler) throw new ToolError(`Unknown method ${method}`);
  // Scripts can have pages of earlier ones in `state`, and must not use them past the others.
  if (!run.hasTab(tabId) && !tablessMethods.has(method)) {
    await requireTab(tabId);
    await step.wait('its turn on the tab', run.useTab(tabId));
  }
  // Looked up for every call, because the user may navigate the tab while the script runs.
  if (!anyTabMethods.has(method)) refusePrivateUrl((await requireTab(tabId)).url);
  if (!readOnlyMethods.has(method)) await step.wait('the tab to get ready', activate(tabId));
  // The script may have ended meanwhile.
  run.signal.throwIfAborted();
  run.starting = step;
  try {
    // Omitted arguments arrive as null; turn them back so parameter defaults apply. Not awaited
    // here: `starting` must be gone before the next call can start.
    return handler(run, tabId, ...args.map((arg) => arg ?? undefined));
  } finally {
    run.starting = undefined;
  }
}

/**
 * Do what a script asked for and send it the result. When the run is aborted, the script gets its
 * answer at once, so that it can end; `run.calls` tells whether the work has ended as well.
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
  /** Address of the tab now, so that `page.url()` is right after a click that opened a page. */
  const address = async () =>
    mayNavigate(method) ? (await chrome.tabs.get(tabId).catch(() => undefined))?.url : undefined;
  const reply = (rest: { value?: unknown; error?: string; url?: string }) =>
    connection.postMessage({ type: 'reply', session, id, ...rest } satisfies ToSandbox);
  const step = run.steps.begin(method, args);
  const work = perform(run, message, step).then(
    (value) => {
      run.steps.end(step, true);
      return value;
    },
    (error: unknown) => {
      run.steps.end(step);
      throw error;
    },
  );
  const countCall = (change: number) => {
    if (tablessMethods.has(method)) return;
    run.busyTabs.set(tabId, (run.busyTabs.get(tabId) ?? 0) + change);
    run.usedAt.set(tabId, Date.now());
  };
  countCall(1);
  const end = () => {
    countCall(-1);
    return run.calls.delete(ended);
  };
  const ended: Promise<boolean> = work.then(end, end);
  run.calls.add(ended);
  try {
    const value = await untilAborted(work, run.signal);
    reply({ value: value ?? null, url: await address() });
  } catch (error) {
    reply({ error: messageOf(error), url: await address() });
  }
}

/**
 * Explain why a script did not start: an earlier one of the same session takes too long.
 * @param session MCP session id.
 * @returns When the earlier one ends at the latest, and what to do instead.
 */
function sessionBusyMessage(session: string): string {
  const endsBy = activeRuns.get(session)?.endsBy;
  const seconds = endsBy ? Math.ceil((endsBy - Date.now()) / 1000) : 0;
  const end = seconds > 0 ? ` It ends within ${seconds}s at the latest.` : '';
  const id = activeRuns.get(session)?.scriptId();
  const advice = id
    ? `call run with {"resume": "${id}"} to wait for it, or with {"stop": "${id}"} to end it`
    : 'try again later';
  return `An earlier script of this connection is still running after ${RUN_LIMITS.queueMs / 1000}s, so this one was not started and nothing was done.${end} Scripts of one connection run one after another, so ${advice}.`;
}

/**
 * Run a script for a session. Scripts of one session run one after another; scripts of several
 * sessions wait for each other only when they use the same tab. Nobody waits for longer than
 * `RUN_LIMITS.queueMs` in all, because the bridge tells the client then that the call has failed.
 * @param session MCP session id.
 * @param code Async function body.
 * @param pick Finds the tab that `page` starts on. Called when it is the script's turn, so that it
 *   does not navigate a tab that an earlier script of the session still works on.
 * @param timeoutMs Time limit; the worker is terminated when a script ignores it.
 * @param control Its signal is aborted when the script has to stop. It then does nothing more,
 *   whether it is running or still waiting for its turn.
 * @param timings Adds up what the call waits for.
 * @returns MCP result with logs, the returned value and attached screenshots.
 */
export async function runScript(
  session: string,
  code: string,
  pick: PickTab,
  timeoutMs: number,
  control: ScriptControl,
  timings: Timings,
): Promise<ToolResult> {
  const sentAt = Date.now();
  let ended = sessionEnds.get(session);
  if (!ended) sessionEnds.set(session, (ended = new AbortController()));
  const givenUp = AbortSignal.any([control.signal, ended.signal]);
  const busy = () => sessionBusyMessage(session);
  const turn = await timings.measure('its turn', takeTurn(`session ${session}`, busy, givenUp));
  try {
    const connection = await connect();
    // Nothing is awaited between this and the moment when the run listens to the signal itself.
    givenUp.throwIfAborted();
    const own = { ...control, signal: givenUp };
    return await execute(connection, session, code, pick, timeoutMs, sentAt, own, timings);
  } finally {
    turn.end();
  }
}

/**
 * End what a script does to the page but did not wait for, before its client gets the answer. Nobody
 * expects a click after that, least of all when the script has failed and is about to be corrected
 * and run again.
 * @param run The run, whose script has ended.
 * @param abort Aborts everything the run still does.
 * @param failed Whether the script has failed. Its steps are stopped at once then; otherwise they get
 *   some time, because it may only have forgotten to wait for them.
 * @returns What became of them, for the client; undefined when there were none.
 */
async function endSteps(
  run: ActiveRun,
  abort: AbortController,
  failed: boolean,
): Promise<string | undefined> {
  const steps = run.steps.acting();
  const all = Promise.all(steps.map((step) => step.ended)).then(() => true);
  const inTime = !failed && (await within(all, LEFTOVER_MS, false));
  if (!inTime) {
    if (failed || steps.length) abort.abort(new ToolError('The script has already ended'));
    await within(all, GRACE_MS, false);
  }
  if (!steps.length) return undefined;
  if (failed) {
    const stopped = steps.filter(({ outcome }) => outcome !== 'done').map(({ what }) => what);
    return stopped.length
      ? `Stopped by the error, so look whether it had an effect before you repeat it: ${stopped.join(', ')}`
      : undefined;
  }
  const outcomes = steps.map(({ what, outcome }) => {
    const became = outcome === 'done' ? 'done' : inTime ? 'failed' : 'stopped';
    return `${what} (${became})`;
  });
  return `Note: the script ended without waiting for ${outcomes.join(', ')}. Put await before every step.`;
}

/**
 * Wait for the calls a finished script did not await, and stop those that take long. Also waits
 * until its cleanups are done, so that they cannot undo what the next script sets up. Always ends
 * within `LEFTOVER_MS` and `STUCK_MS`, because the tabs of the run stay reserved until then.
 * @param run Finished run.
 * @param abort Aborts everything the run still does.
 * @param cleaning Cleanups under way; none of them rejects.
 */
async function finishLeftovers(
  run: ActiveRun,
  abort: AbortController,
  cleaning: (void | Promise<void>)[],
): Promise<void> {
  const rest = Promise.all([...run.calls, ...cleaning]).then(() => true);
  if (!abort.signal.aborted) {
    if (await within(rest, LEFTOVER_MS, false)) return;
    abort.abort(new ToolError('The script has already ended'));
  }
  await within(rest, STUCK_MS, false);
}

/**
 * Run one script now, or as soon as no other session's script uses its tab.
 * @param connection Port to the sandbox.
 * @param session MCP session id.
 * @param code Async function body.
 * @param pick Finds the tab that `page` starts on.
 * @param timeoutMs Time limit, counted from when the script starts.
 * @param sentAt When the client sent the script. It may wait for its first tab for `queueMs` from then.
 * @param control Its signal is aborted when the script has to stop; not yet when this is called.
 * @param timings Adds up what the call waits for.
 */
async function execute(
  connection: chrome.runtime.Port,
  session: string,
  code: string,
  pick: PickTab,
  timeoutMs: number,
  sentAt: number,
  { signal: givenUp, notes, onProgress, id: scriptId }: ScriptControl,
  timings: Timings,
): Promise<ToolResult> {
  const abort = new AbortController();
  /** What to do when the run is over, and whether it is. */
  const deferred: (() => void | Promise<void>)[] = [];
  let isOver = false;
  /** Tabs being prepared for the script, see `prepare`. */
  const prepared = new Map<number, Promise<void>>();
  /** Tabs that are. */
  const ready = new Set<number>();
  /** Whether the script has opened several addresses at the same time. */
  let isParallel = false;
  /** Tabs this run has to itself, or waits for. */
  const turns = new Map<number, TabTurn>();
  const endTurns: (() => void)[] = [];
  /** Say that the script does not use its tabs any more. Ending the turns takes a little longer. */
  const endUses: (() => void)[] = [];
  /**
   * Get a tab for this run alone, once.
   * @param tabId Tab id.
   * @param turn Gets the function that gives the tab back.
   * @returns Whether another script had to finish first.
   */
  const reserve = async (tabId: number, turn: TabTurn): Promise<boolean> => {
    // Once the script runs, its own time limit ends the waiting in any case.
    const patienceMs = run.endsBy
      ? RUN_LIMITS.queueMs
      : Math.max(sentAt + RUN_LIMITS.queueMs - Date.now(), 0);
    const busy = () => busyMessage(session, tabId, patienceMs);
    const taking = takeTurn(`tab ${tabId}`, busy, abort.signal, patienceMs);
    const { waited, end } = await timings.measure('its turn', taking);
    const stopUse = startUse(session, tabId, run.endsBy ?? Date.now() + timeoutMs);
    let isUsed = true;
    const endUse = () => {
      if (isUsed) stopUse();
      isUsed = false;
    };
    turn.end = () => {
      endUse();
      end();
    };
    endTurns.push(end);
    // A call that the script did not wait for may get here when it is over.
    if (isOver) endUse();
    else endUses.push(endUse);
    return waited;
  };
  /**
   * Wait for the turn on a tab. Calls of the run that need the same tab share one.
   * @param tabId Tab id.
   * @returns The turn, with this call among its users.
   */
  const waitForTurn = async (tabId: number): Promise<TabTurn> => {
    let turn = turns.get(tabId);
    if (!turn) {
      const created: TabTurn = { granted: Promise.resolve(false), users: 0, end: () => undefined };
      created.granted = reserve(tabId, created);
      created.granted.catch(() => turns.delete(tabId));
      turns.set(tabId, (turn = created));
    }
    turn.users += 1;
    await turn.granted;
    return turn;
  };
  let finish!: ActiveRun['finish'];
  const finished = new Promise<Outcome>((resolve) => {
    finish = (outcome) => {
      run.ended = true;
      resolve(outcome);
    };
  });
  const runId = ++lastRunId;
  const events = new ScriptEvents((listener, data) =>
    connection.postMessage({ type: 'event', session, runId, listener, data } satisfies ToSandbox),
  );
  /**
   * Decide about a dialog: the user's own ones first, then the script's listener, then what the
   * script announced for this tab with `onDialog`.
   * @param tabId Tab the dialog opened in.
   * @param dialog Kind, message and default text.
   */
  const decide = async (tabId: number, dialog: OpenDialog): Promise<DialogDecision> => {
    if (run.handedOver) return 'user';
    const listener = run.dialogListeners.get(tabId);
    const answer = listener && (await events.ask(listener, dialog, crypto.randomUUID()));
    return (answer as DialogDecision) || run.dialogPolicies.get(tabId);
  };
  /**
   * Hold the debugger for a tab that is the run's, answer dialogs there, and notice the tabs that its
   * page opens.
   * @param tabId Tab id.
   * @returns Resolves when done, or when there is no debugger to be had.
   */
  const prepare = async (tabId: number): Promise<void> => {
    run.defer(watchPopups(tabId, (id) => void run.opened.add(id)));
    try {
      await timings.measure('the debugger', hold(tabId, 'run'));
    } catch (error) {
      // Reading and DOM-event fallbacks still work without the debugger.
      if (!(error instanceof DebuggerUnavailableError)) throw error;
      run.notes.push(`Note: ${error.message} Using simulated input.`);
      ready.add(tabId);
      return;
    }
    const stop = answerDialogs(
      tabId,
      (dialog) => decide(tabId, dialog),
      (dialog) => {
        run.dialogs.set(tabId, [...(run.dialogs.get(tabId) ?? []), dialog]);
        run.notes.push(`Note: ${dialog.type} dialog "${dialog.message}" was ${dialog.action}ed.`);
      },
    );
    run.defer(() => {
      stop();
      release(tabId, 'run');
    });
    // Tells a missing element on a loading page from one that will never come.
    run.defer(await timings.measure('the debugger', watchTraffic(tabId, 'run-traffic')));
    ready.add(tabId);
  };
  const run: ActiveRun = {
    id: crypto.randomUUID(),
    runId,
    session,
    signal: abort.signal,
    timeoutMs,
    sentAt,
    events,
    dialogListeners: new Map(),
    handedOver: false,
    images: [],
    notes: [...notes],
    scriptId,
    dialogs: new Map(),
    dialogPolicies: new Map(),
    logs: [],
    calls: new Set(),
    busyTabs: new Map(),
    usedAt: new Map(),
    steps: new Steps(timings),
    slept: 0,
    opened: new Set(),
    repeats: noteRepeats(session, code),
    seen: new Map(),
    resized: new Map(),
    restyled: new Set(),
    defer: (cleanup) => void (isOver ? cleanup() : deferred.push(cleanup)),
    finish,
    ended: false,
    stop(reason) {
      abort.abort(new ToolError(reason));
      finish({ error: reason });
    },
    halt: (reason) => halt(reason, `${reason} \`state\` was reset.`),
    hasTab: (tabId) => ready.has(tabId),
    claims(isAlone) {
      if (!isAlone) isParallel = true;
      const isRecent = (tabId: number) => Date.now() - (run.usedAt.get(tabId) ?? 0) < IDLE_MS;
      return {
        has: (tabId) => !!run.busyTabs.get(tabId) || (isParallel && isRecent(tabId)),
        add: (tabId) => run.usedAt.set(tabId, Date.now()),
      };
    },
    async useFound(find) {
      /** Number of the first choice. Looking again is no new one: the client may have chosen since. */
      let choice: number | undefined;
      for (;;) {
        const found = await find();
        choice ??= found.choice;
        const { id } = found.tab;
        const isOwn = prepared.has(id);
        const turn = await waitForTurn(id);
        // Nobody else could move a tab that the script had already. One that did not have to be
        // waited for may be moving by itself, as start pages do, and looking again would not help.
        const isLost = !isOwn && (await turn.granted) && !(await isStillThere(found));
        if (!isLost) {
          await run.useTab(id);
          // Nobody knows about the choice of a script that was cancelled meanwhile.
          abort.signal.throwIfAborted();
          rememberTab(session, id, choice);
          return found;
        }
        turn.users -= 1;
        if (turn.users) continue;
        turns.delete(id);
        turn.end();
      }
    },
    async useTab(tabId) {
      await waitForTurn(tabId);
      refuseCancelled(tabId, sentAt);
      let preparing = prepared.get(tabId);
      if (!preparing) {
        preparing = prepare(tabId);
        prepared.set(tabId, preparing);
        preparing.catch(() => prepared.delete(tabId));
      }
      await preparing;
    },
  };
  /**
   * Stop the script, first gently and then by terminating its worker. All its page calls fail from
   * now on, so it can do no more harm even while it goes on. A script that has not started never
   * will, and its worker with `state` stays.
   * @param reason Error of those calls.
   * @param forced Result when the worker had to be terminated.
   */
  const halt = (reason: string, forced: string) => {
    if (abort.signal.aborted) return;
    abort.abort(new ToolError(reason));
    connection.postMessage({ type: 'abort', session, runId, reason } satisfies ToSandbox);
    setTimeout(() => {
      // The worker of a script that has ended, or never started, does nothing that must be stopped.
      if (!started || run.ended || activeRuns.get(session) !== run) return;
      connection.postMessage({ type: 'kill', session } satisfies ToSandbox);
      finish({ error: forced });
    }, GRACE_MS);
  };
  const onTimeout = () => {
    // Asked for before the calls are aborted, because that ends them.
    const step = run.steps.describe();
    halt(
      `The script reached its time limit of ${timeoutMs}ms${step ? ` during ${step}` : ''}`,
      `The script did not stop within its time limit of ${timeoutMs}ms and was terminated; \`state\` was reset.${step ? ` It was in ${step}.` : ''}`,
    );
  };
  const onCancel = () => {
    const reason = messageOf(givenUp.reason);
    // Whoever has stopped it gets the result. One that has not started has done nothing.
    if (run.endsBy && reason === CANCELLED) {
      const time = ((Date.now() - run.endsBy + timeoutMs) / 1000).toFixed(1);
      const step = run.steps.describe();
      const done = run.steps.describeFinished(DONE_BEFORE);
      const lost = `Note: an earlier call got no answer, because the client gave it up after ${time}s. Its script was stopped${step ? ` during ${step}` : ''}.`;
      cutOffs.set(
        session,
        `${lost}${describeWaiting(ready, mainTab, 'waited')}${done ? `\n${done}` : ''}`,
      );
    }
    const step = run.steps.describe();
    const text = step ? `${reason} It was in ${step}.` : reason;
    halt(text, `${text} \`state\` was reset.`);
  };
  /** The tab that the script starts on. */
  let mainTab = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  const aborted = new Promise<never>((_, reject) => {
    abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true });
  });
  aborted.catch(() => undefined);

  activeRuns.set(session, run);
  givenUp.addEventListener('abort', onCancel, { once: true });
  try {
    // A slow page must not keep a cancelled call, and with it the session's next one, waiting.
    const find = () =>
      timings.measure('the tab', Promise.race([pick(abort.signal, sentAt), aborted]));
    const { tab: picked, note } = await Promise.race([run.useFound(find), aborted]);
    if (note) run.notes.push(note);
    // The script that was there before may have navigated or closed the tab.
    const waited = await turns.get(picked.id)?.granted;
    const tab = waited ? await requireTab(picked.id) : picked;
    abort.signal.throwIfAborted();
    timer = setTimeout(onTimeout, timeoutMs);
    run.endsBy = Date.now() + timeoutMs;
    mainTab = tab.id;
    const cutOff = cutOffs.get(session);
    if (cutOff) run.notes.push(cutOff);
    cutOffs.delete(session);
    onProgress(() => describeProgress(run, ready, mainTab));
    started = true;
    connection.postMessage({
      type: 'run',
      session,
      runId: run.runId,
      code,
      page: pageInfo(tab),
    } satisfies ToSandbox);
    const result = await finished;
    clearTimeout(timer);
    // Its listeners cannot decide about dialogs any more, which would keep a click waiting.
    events.close();
    const left = await endSteps(run, abort, result.error !== undefined);
    if (left) run.notes.push(left);
    const waiting = result.error !== undefined && describeWaiting(ready, tab.id);
    if (waiting) run.notes.push(`Note: only the script has ended.${waiting}`);
    const isStopped = givenUp.aborted && messageOf(givenUp.reason) === STOPPED;
    return await format(run, tab.id, result, isStopped);
  } finally {
    clearTimeout(timer);
    givenUp.removeEventListener('abort', onCancel);
    activeRuns.delete(session);
    run.steps.clear();
    events.close();
    isOver = true;
    endUses.forEach((end) => end());
    const cleaning = deferred.map((cleanup) => cleanup());
    // The result does not wait for this, only the next script on these tabs does.
    void finishLeftovers(run, abort, cleaning).then(() => endTurns.forEach((end) => end()));
  }
}

/**
 * Tell how a script ended that its client has stopped. It may have caught that.
 * @param reason Error of the script, if it ended with one.
 */
function describeStop(reason: string | undefined): string {
  if (reason === undefined) return `${STOPPED} It went on to its end after that.`;
  return reason.startsWith(STOPPED) ? reason : `${STOPPED} It ended with another error: ${reason}`;
}

/**
 * Tell about the tabs that the pages of a script have opened and that it has not used. Otherwise the
 * model sees only that its page has not changed after a click.
 * @param run Finished run.
 * @returns A line for each tab that is still open, up to `MAX_OPENED`. Addresses are cut, and
 *   credentials in them hidden.
 */
async function describeOpened(run: ActiveRun): Promise<string[]> {
  const unknown = [...run.opened].filter((id) => !run.hasTab(id));
  const tabs = await Promise.all(unknown.map((id) => chrome.tabs.get(id).catch(() => undefined)));
  const open = tabs.filter((tab) => tab !== undefined);
  return open.slice(0, MAX_OPENED).map((tab) => {
    const url = redactUrl(tab.pendingUrl || tab.url || 'about:blank').slice(0, MAX_OPENED_URL);
    return `Note: a new tab was opened from the page: [tab ${tab.id}] ${url}. Pass tab: ${tab.id}, or use tabs.use(${tab.id}) in a script.`;
  });
}

/**
 * Build the tool result: where the script ended up, its logs, and its value or error.
 * @param run Finished run.
 * @param tabId Tab the script started on.
 * @param outcome Output or error from the sandbox.
 * @param isStopped Whether the client has ended the script, so that this is no error.
 */
async function format(
  run: ActiveRun,
  tabId: number,
  { output, outputLength, error: reason }: Outcome,
  isStopped: boolean,
): Promise<ToolResult> {
  // The client wanted it to end, so nothing that comes of this is an error of the call.
  const error = isStopped ? undefined : reason;
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const opened = await describeOpened(run);
  // Nobody reads this when the session has ended, and nothing may be remembered for it any more.
  const hasReader = sessionEnds.has(run.session);
  const unread = hasReader ? noteUnread(run.session, run.unread) : undefined;
  const hasSlept = run.slept >= SLEEP_HINT_MS && hasReader && isNews(run.session, 'waitForTimeout');
  if (hasSlept) noteTold(run.session, ['waitForTimeout']);
  const head = [
    tab ? `[tab ${tabId}] ${tab.title} ${tab.url}` : `[tab ${tabId}] closed`,
    ...run.notes,
    ...opened,
    ...(unread ? [unread] : []),
    ...(error !== undefined && tab?.status === 'loading'
      ? ['Note: the page is still loading.']
      : []),
    ...(run.repeats ? [repeatHint(run.repeats)] : []),
    ...(hasSlept
      ? [
          `Note: ${run.slept / 1000}s went into waitForTimeout. page.waitForResponse() and locator.waitFor() return as soon as the result is there. So does page.waitForFunction(fn, arg, {timeout: ms}), for example instead of a loop with pauses: it repeats fn in the page until that returns a truthy value (an empty array is one), and returns it.`,
        ]
      : []),
  ];
  if (isStopped) head.push(`Note: ${describeStop(reason)}`);
  const done =
    reason !== undefined && run.steps.describeFinished(isStopped ? DONE_BEFORE : undefined);
  if (done) head.push(done);
  const text = fitOutput({ head, logs: run.logs, error, output, outputLength });
  return { content: [{ type: 'text', text }, ...run.images], isError: error !== undefined };
}

/**
 * Destroy the sandbox of a session that ended, stop its script and drop those that wait.
 * @param session MCP session id.
 */
export async function closeSandbox(session: string): Promise<void> {
  sessionEnds.get(session)?.abort(new ToolError(CLIENT_GONE));
  sessionEnds.delete(session);
  cutOffs.delete(session);
  scripts.delete(session);
  activeRuns.get(session)?.stop(CLIENT_GONE);
  if (port) (await port).postMessage({ type: 'kill', session } satisfies ToSandbox);
}

/** Create the offscreen document early, so the first script does not wait for it. */
export function warmUp(): void {
  connect().catch(() => undefined);
}
