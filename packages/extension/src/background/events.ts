/** Page events a script can listen to with `page.on` and `page.waitForEvent`. */
import { watchConsole } from './console';
import { listen } from './debugger';
import { ToolError } from './errors';
import { watchPopups } from './files';
import { waitForLoadState } from './navigation';
import type { Run } from './page-api';
import { isPrivateUrl } from './private-pages';
import { redactHeaders } from './redact';
import { pageInfo, requireTab } from './tabs';
import { isPreflight, requestData, responseBody, watchTraffic, type RequestData } from './traffic';
import { NETWORK_EVENTS, PAGE_EVENTS } from '../page-events';

/** Time a new page gets to load before the script hears about it. */
const POPUP_LOAD_MS = 20_000;

/**
 * Report network events. A response is reported when its headers arrive; its body is read when the
 * script asks for it. What the browser sends by itself, see `isPreflight`, is not reported.
 * @param run Current run.
 * @param tabId Target tab.
 * @param listener Listener id.
 * @param name One of NETWORK_EVENTS.
 * @returns Function that stops reporting.
 */
async function subscribeToNetwork(
  run: Run,
  tabId: number,
  listener: string,
  name: string,
): Promise<() => void> {
  const open = new Map<string, { request: RequestData; finish: () => void }>();
  const release = await watchTraffic(tabId, 'events');
  const stopListening = listen(tabId, (method, params, sessionId) => {
    if (method === 'Network.requestWillBeSent') {
      // The user may open a local file in the tab meanwhile.
      if (isPrivateUrl(params.request.url) || isPreflight(params)) return;
      const request = requestData(params.request, params.type);
      open.set(params.requestId, { request, finish: () => undefined });
      if (name === 'request') run.events.emit(listener, { request });
      return;
    }
    const entry = open.get(params?.requestId);
    if (!entry) return;
    const { request } = entry;
    if (method === 'Network.responseReceived' && name === 'response') {
      const finished = new Promise<void>((resolve) => (entry.finish = resolve));
      const key = `${tabId}:${params.requestId}`;
      run.events.bodies.set(key, async () => {
        await finished;
        return responseBody(tabId, params.requestId, sessionId);
      });
      const { status, headers } = params.response;
      run.events.emit(listener, { request, status, headers: redactHeaders(headers), key });
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      open.delete(params.requestId);
      entry.finish();
      const failed = method === 'Network.loadingFailed';
      const failure = failed ? (params.blockedReason ?? params.errorText) : undefined;
      if (name === (failed ? 'requestfailed' : 'requestfinished'))
        run.events.emit(listener, { request, failure });
    }
  });
  return () => {
    stopListening();
    release();
    // Nobody will report the end of what is still loading.
    open.forEach(({ finish }) => finish());
  };
}

/** Functions that end a subscription, by run and listener id. */
const subscriptions = new WeakMap<Run, Map<string, () => void>>();

/**
 * Start reporting an event of a tab to a listener. Ends with the script, or with `unsubscribe`.
 * @param run Current run.
 * @param tabId Target tab.
 * @param listener Listener id made by the worker.
 * @param name Name of the event as in Playwright.
 * @returns Resolves when no later event can be missed; rejects for unknown events.
 */
export async function subscribe(
  run: Run,
  tabId: number,
  listener: string,
  name: string,
): Promise<void> {
  let stop: () => void;
  if (NETWORK_EVENTS.includes(name)) stop = await subscribeToNetwork(run, tabId, listener, name);
  else if (name === 'console' || name === 'pageerror') {
    const kind = name === 'console' ? 'console' : 'error';
    stop = await watchConsole(tabId, (event) => {
      if (event.kind === kind) run.events.emit(listener, event);
    });
  } else if (name === 'dialog') {
    run.dialogListeners.set(tabId, listener);
    stop = () => {
      if (run.dialogListeners.get(tabId) === listener) run.dialogListeners.delete(tabId);
    };
  } else if (name === 'popup') {
    const seen = new Set<number>();
    stop = watchPopups(tabId, async (id) => {
      if (seen.has(id)) return;
      seen.add(id);
      try {
        await waitForLoadState(id, 'domcontentloaded', POPUP_LOAD_MS, run.signal);
        await run.useTab(id);
        run.events.emit(listener, pageInfo(await requireTab(id)));
      } catch {
        // The page was closed again, or the script has ended.
      }
    });
  } else {
    throw new ToolError(
      `The event "${name}" is not available. Use one of: ${PAGE_EVENTS.join(', ')}`,
    );
  }
  const own = subscriptions.get(run) ?? new Map<string, () => void>();
  subscriptions.set(run, own);
  own.set(listener, stop);
  run.defer(() => unsubscribe(run, listener));
}

/**
 * Stop reporting to a listener.
 * @param run Current run.
 * @param listener Listener id; one that has ended already is ignored.
 */
export function unsubscribe(run: Run, listener: string): void {
  const own = subscriptions.get(run);
  own?.get(listener)?.();
  own?.delete(listener);
}
