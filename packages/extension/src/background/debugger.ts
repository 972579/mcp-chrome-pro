/**
 * Shared chrome.debugger connections.
 *
 * Attaching shows Chrome's "is debugging this browser" bar and costs a round trip, so one
 * connection per tab is shared by all users and kept for a few seconds after the last one.
 */
import { sleep, within } from './clock';
import { DebuggerUnavailableError, messageOf, PageLeftError, ToolError } from './errors';

const PROTOCOL_VERSION = '1.3';
/**
 * How long an unused connection stays attached. Long enough for the model to decide on the next
 * step, because every new attach makes the debugging bar slide in and moves the page.
 */
const LINGER_MS = 10_000;
/**
 * The same while somebody works on the styles of a tab. The user looks at the page then, and between
 * two steps the model edits files, so the bar would come and go, and the page jump, all the time.
 */
const STYLING_LINGER_MS = 60_000;
/** Who works on the styles of each tab, see `keepAttached`. */
const styling = new Map<number, Set<string>>();

/**
 * Keep the connection to a tab for longer after its last use, or for the normal time again.
 * @param tabId Tab.
 * @param reason Names the work and who does it; the tab is kept while there is one.
 * @param isOn Whether the work goes on.
 */
export function keepAttached(tabId: number, reason: string, isOn: boolean): void {
  const reasons = styling.get(tabId) ?? new Set();
  if (isOn) styling.set(tabId, reasons.add(reason));
  else if (reasons.delete(reason) && !reasons.size) {
    styling.delete(tabId);
    // The time that is left was meant for work that has ended.
    const connection = connections.get(tabId);
    if (connection && !connection.holders.size) detachLater(tabId, connection);
  }
}

/**
 * How long after an attach the page may still have its old size; nearly twice what the bar needs.
 * Not every Chrome shrinks the page step by step while the bar slides in. On Linux the size changes
 * only once, about 150ms after the attach, and the page looks steady until then.
 */
const BAR_SLIDE_MS = 300;
/** How long Chrome keeps the bar after a detach. */
const BAR_LINGER_MS = 4500;
/** Until when the bar of this extension is certainly up; Infinity while something is attached. */
let barUntil = 0;
/**
 * Chrome shows one debugging bar per extension name. While the bar of another extension with the
 * same name is up, for example of a second copy of this one, Chrome accepts an attach but drops it
 * at once, without an error; the event that follows says that the user had cancelled it. The bar disappears five seconds after its detach.
 */
const SAME_NAME_BAR_MS = 6000;
const RETRY_MS = 250;
/** Do not wait again when the other copy turned out to keep its connection. */
const REFUSED_MEMORY_MS = 20_000;
let refusedAt = 0;

/**
 * Longest time for a page to answer the first command. Chrome never answers for one with an open
 * dialog, and whoever waited for that would keep the tab from everybody else.
 */
export const ENABLE_LIMIT_MS = 10_000;
/** Error of everything that needs such a page. */
const HANGS =
  'The page does not answer, so nothing was done. Perhaps a dialog such as an alert is open in it, which only the user can answer, or its code is busy. Ask the user to look at the tab, or close it with the tabs tool and open the address again.';

type EventHandler = (method: string, params: any, sessionId?: string) => void;

interface Connection {
  ready: Promise<void>;
  holders: Map<string, number>;
  handlers: Set<EventHandler>;
  detachTimer?: ReturnType<typeof setTimeout>;
  /** When Chrome accepted the connection, which is when the bar starts to appear. */
  attachedAt: number;
  /** The bar appeared with this connection, so the page is still moving when it is first used. */
  cold: boolean;
  /** Set once the page was told that it is focused. */
  activated?: Promise<unknown>;
  /** Pending while the bar may still be moving the page, see `steady`. */
  moving?: Promise<void>;
}

const connections = new Map<number, Connection>();
/**
 * Tabs whose connection the user has ended with "Cancel" on Chrome's bar. Only a new script or
 * screenshot may connect to them again; what is left of the old one must not bring the bar back.
 */
const cancelled = new Set<number>();
/** When the user did so last, by tab. */
const cancelTimes = new Map<number, number>();
/** Holders that stand for a new decision to work on a tab. */
const STARTERS = new Set(['run', 'screenshot']);
/** Told about tabs whose connection the user has ended. */
const cancelHandlers = new Set<(tabId: number) => void>();

/**
 * Hear when the user presses "Cancel" on Chrome's debugging bar. It ends the connections of all
 * tabs, and each one is reported.
 * @param handler Receives the tab.
 */
export function onUserCancel(handler: (tabId: number) => void): void {
  cancelHandlers.add(handler);
}

/**
 * Refuse a tab that the user has taken back with "Cancel" after a script was sent. The script must not
 * go on with it then, also when it had not come to it yet. Has to be asked before anything is done to
 * the tab, and bringing it to another address is the first thing.
 * @param tabId Tab that the script wants to use; throws when it may not.
 * @param sentAt When the script was sent, as from `Date.now()`.
 */
export function refuseCancelled(tabId: number, sentAt: number): void {
  if ((cancelTimes.get(tabId) ?? 0) < sentAt) return;
  throw new ToolError(
    'The user pressed "Cancel" on Chrome\'s debugging bar while this script was waiting, so it has done nothing in the tab. Ask them before you go on with this tab.',
  );
}

/**
 * Whether any debugger is attached to a tab.
 * @param tabId Tab to check.
 */
async function isDebugged(tabId: number): Promise<boolean> {
  const targets = await chrome.debugger.getTargets();
  return targets.some((target) => target.tabId === tabId && target.attached);
}

/**
 * Attach to a tab and make sure that the connection works. The page does not notice this; see
 * `activate` for what it can notice.
 * @param tabId Tab to attach to.
 * @returns Resolves when commands can be sent; rejects with DebuggerUnavailableError, or with a
 *   ToolError when the tab is closed.
 */
async function connect(tabId: number): Promise<void> {
  const patience = Date.now() - refusedAt < REFUSED_MEMORY_MS ? 0 : SAME_NAME_BAR_MS;
  const deadline = Date.now() + patience;
  for (let dropped = false; ;) {
    try {
      await chrome.debugger.attach({ tabId }, PROTOCOL_VERSION);
      // Needed for dialogs, and the first command shows whether Chrome kept the connection.
      const enabling = chrome.debugger.sendCommand({ tabId }, 'Page.enable').then(() => true);
      if (!(await within(enabling, ENABLE_LIMIT_MS, false))) throw new ToolError(HANGS);
      refusedAt = 0;
      return;
    } catch (error) {
      if (error instanceof ToolError) {
        await chrome.debugger.detach({ tabId }).catch(() => undefined);
        throw error;
      }
      const message = messageOf(error);
      if (/no tab with (?:given )?id/i.test(message))
        throw new ToolError(`Tab ${tabId} is closed.`);
      const refused = /already attached/i.test(message);
      if (!refused && !/is not attached/i.test(message)) {
        throw new DebuggerUnavailableError(`Chrome does not allow debugging this tab: ${message}`);
      }
      await chrome.debugger.detach({ tabId }).catch(() => undefined);
      // The message is the same when Chrome still counts our own dropped connection.
      if (refused && (await isDebugged(tabId))) {
        throw new DebuggerUnavailableError(
          'Another tool (for example Playwriter) is debugging this tab. Stop it there first, or use another tab.',
        );
      }
    }
    if (Date.now() >= deadline) {
      refusedAt = Date.now();
      throw new DebuggerUnavailableError(
        'Chrome dropped the debugger connection, because another copy of this extension is using it. Disable the other copy in chrome://extensions.',
      );
    }
    await sleep(RETRY_MS);
  }
}

/**
 * Hold a debugger connection for a tab. Every call needs a matching `release`.
 * @param tabId Tab to attach to.
 * @param holder Name of the user, e.g. `run` or `network`.
 * @returns Resolves when attached; rejects with DebuggerUnavailableError, also for the rest of a
 *   script that the user has ended with "Cancel".
 */
export async function hold(tabId: number, holder: string): Promise<void> {
  if (STARTERS.has(holder)) cancelled.delete(tabId);
  else if (cancelled.has(tabId))
    throw new DebuggerUnavailableError('The user has ended the debugging of this tab.');
  let connection = connections.get(tabId);
  if (!connection) {
    const created: Connection = {
      ready: connect(tabId).then(() => {
        created.attachedAt = Date.now();
      }),
      holders: new Map(),
      handlers: new Set(),
      attachedAt: 0,
      cold: !connections.size && Date.now() > barUntil,
    };
    connection = created;
    connections.set(tabId, connection);
  }
  clearTimeout(connection.detachTimer);
  connection.holders.set(holder, (connection.holders.get(holder) ?? 0) + 1);
  try {
    await connection.ready;
  } catch (error) {
    if (connections.get(tabId) === connection) connections.delete(tabId);
    throw error;
  }
}

/**
 * Close a connection that nobody holds, unless somebody does again before long.
 * @param tabId Tab the connection belongs to.
 * @param connection The connection.
 */
function detachLater(tabId: number, connection: Connection): void {
  clearTimeout(connection.detachTimer);
  const linger = styling.has(tabId) ? STYLING_LINGER_MS : LINGER_MS;
  connection.detachTimer = setTimeout(() => {
    if (connection.holders.size || connections.get(tabId) !== connection) return;
    connections.delete(tabId);
    barUntil = Date.now() + BAR_LINGER_MS;
    chrome.debugger.detach({ tabId }).catch(() => undefined);
  }, linger);
}

/**
 * Give up one hold. The connection closes a few seconds after the last one is gone.
 * @param tabId Tab the hold belongs to.
 * @param holder Name used in `hold`.
 */
export function release(tabId: number, holder: string): void {
  const connection = connections.get(tabId);
  if (!connection) return;
  const count = (connection.holders.get(holder) ?? 0) - 1;
  if (count > 0) connection.holders.set(holder, count);
  else connection.holders.delete(holder);
  if (connection.holders.size) return;
  detachLater(tabId, connection);
}

/**
 * Runs in the page: wait until its size has stopped changing. The debugging bar takes about 170ms
 * to slide in above the visible tab and shrinks the page, mostly step by step; positions measured
 * meanwhile are outdated by the time a click arrives.
 * @param least Milliseconds to watch at least when the size does not change, because the page may
 *   not have started to move. Once it has moved and stopped, there is nothing more to wait for.
 * @returns Resolves after 100ms without a change, or after one second.
 */
function steadyViewport(least: number): Promise<void> {
  return new Promise((resolve) => {
    const start = performance.now();
    let size = `${innerWidth}x${innerHeight}`;
    let moved = false;
    let since = start;
    let frames = 0;
    const check = () => {
      const now = performance.now();
      const current = `${innerWidth}x${innerHeight}`;
      if (current !== size) {
        size = current;
        moved = true;
        since = now;
        frames = 0;
      } else frames += 1;
      // Counting frames as well keeps a page that was busy for a while from passing at once.
      const steady = (moved || now - start >= least) && now - since >= 100 && frames >= 4;
      if (steady || now - start > 1000) resolve();
      else requestAnimationFrame(check);
    };
    check();
  });
}

/** How often to look again when a navigation interrupts the look at the page's size. */
const STEADY_ATTEMPTS = 5;
/**
 * Longest look at the page's size. `steadyViewport` ends after one second by itself, but only when
 * the page is drawn; one that is not drawn does not move either.
 */
const STEADY_LIMIT_MS = 1500;

/**
 * Watch a tab until the debugging bar has stopped moving its page. Tabs in the background are not
 * moved, because the bar belongs to the visible one.
 * @param tabId Attached tab.
 * @param attachedAt When it was attached; the bar needs `BAR_SLIDE_MS` from then on.
 * @returns Resolves when the page is at rest, or cannot be watched; never rejects.
 */
async function barSettled(tabId: number, attachedAt: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab?.active) return;
  for (let attempt = 0; attempt < STEADY_ATTEMPTS; attempt += 1) {
    const least = Math.max(0, attachedAt + BAR_SLIDE_MS - Date.now());
    // A navigation ends the evaluation with an error, while the bar goes on moving the new page.
    const watching = chrome.debugger
      .sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: `(${steadyViewport})(${least})`,
        awaitPromise: true,
      })
      .then(
        () => true,
        () => false,
      );
    const watched = await within(watching, STEADY_LIMIT_MS, true);
    if (watched) return;
    await sleep(50);
  }
}

/**
 * Wait until the debugging bar has stopped moving the page. Needed before positions are measured or
 * used without a check of what the input hit; clicks have such a check and do not wait, unless the
 * bar makes the page jump, see `barJumps`. Only the first action on a tab makes the page move, so
 * before one there is nothing to wait for.
 * @param tabId Tab whose connection the caller holds.
 * @returns True when it had to wait, so that positions measured before are outdated.
 */
export async function steady(tabId: number): Promise<boolean> {
  const moving = connections.get(tabId)?.moving;
  if (!moving) return false;
  await moving;
  return true;
}

/** Whether the bar moves the page in one jump, see `barJumps`. */
let jumps: Promise<boolean> | undefined;

/**
 * Whether the debugging bar moves the page in one jump instead of small steps, as it does on Linux.
 * Then the page can jump between the press and the release of a click, which is half a click that
 * must not be repeated. Small steps rarely take an element away from under the pointer.
 * @returns True on Linux; asked once and remembered.
 */
export function barJumps(): Promise<boolean> {
  return (jumps ??= chrome.runtime.getPlatformInfo().then(
    ({ os }) => os === 'linux',
    () => false,
  ));
}

/**
 * Make a background tab behave as if the user were looking at it, so its timers and animation
 * frames run at full speed and it accepts keyboard input. The page receives focus and visibility
 * events, to which it may react (a focused dropdown can open, for example), so this is only for
 * steps that act or wait, never for reading. On a new connection it also starts to watch the
 * debugging bar, without waiting for it; see `steady`.
 * @param tabId Tab whose connection the caller holds; nothing happens without a connection.
 */
export async function activate(tabId: number): Promise<void> {
  const connection = connections.get(tabId);
  if (!connection) return;
  await connection.ready;
  if (!connection.activated) {
    connection.activated = command({ tabId }, 'Emulation.setFocusEmulationEnabled', {
      enabled: true,
    });
    if (connection.cold) {
      connection.moving = barSettled(tabId, connection.attachedAt).then(() => {
        connection.moving = undefined;
      });
    }
  }
  await connection.activated;
}

/**
 * What Chrome says about a command that was under way when its connection ended, and about one that
 * was sent right after that, before anybody could know.
 */
const CUT_OFF = /detached while handling|debugger is not attached/i;
/** Time for the event that says why the connection has ended. It comes right after the error. */
const REASON_MS = 100;

/** What the protocol says when a page goes away under a script, with all numbers of its nodes. */
const LEFT =
  /cannot find context|context was destroyed|inspected target navigated|cannot find object|no search session|not find node with given id|document needs to be requested/i;
const LEFT_TEXT =
  'The page was loaded again or left during this step, so it did not come to an end. Look at the page and try again.';

/**
 * Read an error of the protocol, which Chrome passes on as JSON.
 * @param error Thrown value.
 * @returns An error with a text for people.
 */
function plainError(error: unknown): unknown {
  const text = messageOf(error);
  const message = /^\{.*"message":"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] ?? text;
  if (LEFT.test(message)) return new PageLeftError(LEFT_TEXT);
  if (/no tab with (?:given )?id/i.test(message)) return new ToolError('The tab is closed.');
  return message === text ? error : new Error(message);
}

/**
 * Send a command through an open connection.
 * @returns The command's result. When the connection ends meanwhile, whoever is told of the reason
 *   gets to act on it first.
 */
async function command<T>(target: object, method: string, params?: object): Promise<T> {
  try {
    return (await chrome.debugger.sendCommand(target as any, method, params as any)) as T;
  } catch (error) {
    if (!CUT_OFF.test(messageOf(error))) throw plainError(error);
    await sleep(REASON_MS);
    throw new DebuggerUnavailableError('The connection to the tab ended during this step.');
  }
}

/**
 * Send a protocol command, attaching for the duration of the call when nobody holds the tab.
 * @param tabId Target tab.
 * @param method Protocol method.
 * @param params Method parameters.
 * @param sessionId Child session for out-of-process iframes.
 * @returns The command's result.
 */
export async function send<T = any>(
  tabId: number,
  method: string,
  params?: object,
  sessionId?: string,
): Promise<T> {
  const connection = connections.get(tabId);
  if (connection?.holders.size) {
    await connection.ready;
    return command<T>({ tabId, sessionId }, method, params);
  }
  await hold(tabId, 'command');
  try {
    return await command<T>({ tabId, sessionId }, method, params);
  } finally {
    release(tabId, 'command');
  }
}

/**
 * Listen to protocol events of a tab. The caller must hold the connection.
 * @param tabId Tab to listen to.
 * @param handler Receives every event of the tab, child sessions included.
 * @returns Function that stops listening.
 */
export function listen(tabId: number, handler: EventHandler): () => void {
  const connection = connections.get(tabId);
  connection?.handlers.add(handler);
  return () => connection?.handlers.delete(handler);
}

/**
 * Whether a tab currently has a connection.
 * @param tabId Tab to check.
 * @returns True while attached or attaching.
 */
export function isAttached(tabId: number): boolean {
  return connections.has(tabId);
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined) return;
  const handlers = connections.get(source.tabId)?.handlers;
  handlers?.forEach((handler) =>
    handler(method, params, (source as { sessionId?: string }).sessionId),
  );
});

// The user pressed "Cancel" on the bar, the tab closed, or another client took over.
chrome.debugger.onDetach.addListener((source, reason) => {
  const { tabId } = source;
  if (tabId === undefined || (source as { sessionId?: string }).sessionId) return;
  // Chrome says the same when it drops a connection at once because of the bar of another copy, see
  // `SAME_NAME_BAR_MS`. `connect` notices that by itself and tries again.
  if (connections.get(tabId)?.attachedAt === 0) return;
  connections.delete(tabId);
  if (reason !== 'canceled_by_user') return;
  cancelled.add(tabId);
  cancelTimes.set(tabId, Date.now());
  cancelHandlers.forEach((handler) => handler(tabId));
});
chrome.tabs.onRemoved.addListener((tabId) => {
  cancelled.delete(tabId);
  cancelTimes.delete(tabId);
  styling.delete(tabId);
});
