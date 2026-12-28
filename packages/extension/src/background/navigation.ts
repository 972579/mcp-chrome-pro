/**
 * Main-frame navigation tracking.
 *
 * Milestones are recorded for every tab from worker start, so a caller that starts waiting after
 * it triggered a navigation still sees what happened in between. Waiting is event driven.
 */
import { sleep } from './clock';
import { ToolError } from './errors';

export type LoadState = 'commit' | 'domcontentloaded' | 'load';

interface Navigation {
  url: string;
  startedAt: number;
  committedAt: number;
  domContentLoadedAt: number;
  loadedAt: number;
  /** Set when the last navigation failed, e.g. net::ERR_CONNECTION_REFUSED. */
  error?: string;
}

const navigations = new Map<number, Navigation>();
const waiters = new Map<number, Set<() => void>>();
/** Monotonic counter used instead of the clock, so events in the same millisecond keep order. */
let sequence = 0;

/**
 * Current position in the event order. Pass it to `waitForNavigation` as "from now on".
 * @returns A sequence number.
 */
export function mark(): number {
  return ++sequence;
}

/**
 * Get or create the record of a tab.
 * @param tabId Tab id.
 * @returns The mutable record.
 */
function record(tabId: number): Navigation {
  let entry = navigations.get(tabId);
  if (!entry) {
    entry = { url: '', startedAt: 0, committedAt: 0, domContentLoadedAt: 0, loadedAt: 0 };
    navigations.set(tabId, entry);
  }
  return entry;
}

/**
 * Update a tab's record and wake everyone waiting on it.
 * @param tabId Tab id.
 * @param change Fields to set.
 */
function update(tabId: number, change: Partial<Navigation>): void {
  Object.assign(record(tabId), change);
  waiters.get(tabId)?.forEach((wake) => wake());
}

/**
 * Wait for the next event of a tab, or a maximum time.
 * @param tabId Tab id.
 * @param ms Maximum wait.
 * @param signal Abort signal of the current run.
 */
async function nextEvent(tabId: number, ms: number, signal?: AbortSignal): Promise<void> {
  const set = waiters.get(tabId) ?? new Set();
  waiters.set(tabId, set);
  let wake!: () => void;
  const event = new Promise<void>((resolve) => (wake = resolve));
  set.add(wake);
  const timer = new AbortController();
  try {
    const abort = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
    await Promise.race([
      event,
      sleep(ms, abort).catch((e) => signal?.aborted && Promise.reject(e)),
    ]);
  } finally {
    timer.abort();
    set.delete(wake);
  }
}

/**
 * Register the webNavigation listeners. Call once, synchronously, when the worker starts.
 */
export function trackNavigations(): void {
  const main = (d: { frameId: number }) => d.frameId === 0;
  chrome.webNavigation.onBeforeNavigate.addListener((d) => {
    if (main(d)) update(d.tabId, { startedAt: mark(), error: undefined });
  });
  chrome.webNavigation.onCommitted.addListener((d) => {
    if (main(d))
      update(d.tabId, { url: d.url, committedAt: mark(), domContentLoadedAt: 0, loadedAt: 0 });
  });
  chrome.webNavigation.onDOMContentLoaded.addListener((d) => {
    if (main(d)) update(d.tabId, { domContentLoadedAt: mark() });
  });
  chrome.webNavigation.onCompleted.addListener((d) => {
    if (main(d)) update(d.tabId, { loadedAt: mark() });
  });
  chrome.webNavigation.onErrorOccurred.addListener((d) => {
    if (main(d)) update(d.tabId, { error: d.error, loadedAt: mark() });
  });
  // Same-document navigations keep the page loaded; they count as complete at once.
  const sameDocument = (d: { frameId: number; tabId: number; url: string }) => {
    if (!main(d)) return;
    const at = mark();
    update(d.tabId, {
      url: d.url,
      startedAt: at,
      committedAt: at,
      domContentLoadedAt: at,
      loadedAt: at,
    });
  };
  chrome.webNavigation.onHistoryStateUpdated.addListener(sameDocument);
  chrome.webNavigation.onReferenceFragmentUpdated.addListener(sameDocument);
  chrome.tabs.onRemoved.addListener((tabId) => {
    update(tabId, { error: 'tab closed' });
    navigations.delete(tabId);
    waiters.delete(tabId);
  });
}

/**
 * Whether a tab reached a load state at or after a point in time.
 * @param entry Navigation record.
 * @param since Sequence number from `mark`.
 * @param state Requested state.
 */
function reached(entry: Navigation, since: number, state: LoadState): boolean {
  if (entry.committedAt < since) return false;
  if (state === 'commit') return true;
  return state === 'domcontentloaded'
    ? entry.domContentLoadedAt > 0 || entry.loadedAt > 0
    : entry.loadedAt > 0;
}

/**
 * Wait for a navigation that begins after `since`.
 * @param tabId Tab id.
 * @param since Sequence number taken before the navigation was triggered.
 * @param state State to wait for.
 * @param timeoutMs Time limit.
 * @param signal Abort signal of the current run.
 * @returns Resolves when the state is reached; rejects when the navigation fails or times out.
 */
export async function waitForNavigation(
  tabId: number,
  since: number,
  state: LoadState,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const entry = record(tabId);
    if (entry.error && entry.loadedAt >= since) {
      // A download or a 204 response aborts the navigation but leaves the page as it was.
      if (entry.error === 'net::ERR_ABORTED') return;
      throw new ToolError(`Navigation failed: ${entry.error}`);
    }
    if (reached(entry, since, state)) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ToolError(`Page did not reach "${state}" within ${timeoutMs}ms`);
    await nextEvent(tabId, remaining, signal);
  }
}

/**
 * Wait until the current document has reached a load state.
 * @param tabId Tab id.
 * @param state State to wait for.
 * @param timeoutMs Time limit.
 * @param signal Abort signal of the current run.
 */
export async function waitForLoadState(
  tabId: number,
  state: LoadState,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const entry = record(tabId);
    const tab = await chrome.tabs.get(tabId);
    // The tab's own status decides whether anything is loading: it also covers tabs that loaded
    // before the worker started, and events of new windows can arrive out of order.
    if (tab.status === 'complete' && !tab.pendingUrl) return;
    const pending = entry.startedAt > entry.committedAt && !entry.error;
    if (!pending && entry.committedAt > 0 && reached(entry, 0, state)) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ToolError(`Page did not reach "${state}" within ${timeoutMs}ms`);
    await nextEvent(tabId, Math.min(remaining, 250), signal);
  }
}

/**
 * After an action: if it started a navigation, wait until the new document is usable, so the
 * next step does not run against the page that is going away.
 * @param tabId Tab id.
 * @param since Sequence number taken before the action.
 * @param signal Abort signal of the current run.
 */
export async function settle(tabId: number, since: number, signal?: AbortSignal): Promise<void> {
  const entry = navigations.get(tabId);
  if (!entry || entry.startedAt < since || entry.committedAt > entry.startedAt) return;
  await waitForNavigation(tabId, since, 'domcontentloaded', 10_000, signal).catch((error) => {
    // A slow page is not a failed click; later steps wait for their own elements.
    if (signal?.aborted) throw error;
  });
}

/**
 * Wait until the tab's address matches.
 * @param tabId Tab id.
 * @param matches Test for the address.
 * @param timeoutMs Time limit.
 * @param what Description of the expected address for the error.
 * @param signal Abort signal of the current run.
 */
export async function waitForUrl(
  tabId: number,
  matches: (url: string) => boolean,
  timeoutMs: number,
  what: string,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const url = (await chrome.tabs.get(tabId)).url ?? '';
    if (matches(url)) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      throw new ToolError(`URL did not become ${what} within ${timeoutMs}ms; it is ${url}`);
    await nextEvent(tabId, Math.min(remaining, 250), signal);
  }
}
