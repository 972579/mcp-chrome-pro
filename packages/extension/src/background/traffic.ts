/**
 * Network activity of tabs that a script works on: whether anything is still loading, and waiting
 * for a particular response.
 */
import { answerOf, poll } from './clock';
import { ENABLE_LIMIT_MS, hold, listen, release, send } from './debugger';
import { ToolError } from './errors';
import { isPrivateUrl } from './private-pages';
import { redactHeaders, redactUrl } from './redact';
import { urlMatcher, type UrlPattern } from '../url-pattern';

/** Requests a page makes for data; the rest are assets, which say nothing about its state. */
const DATA_TYPES = new Set(['XHR', 'Fetch', 'Document']);
/** Requests open for longer are long polls, which would keep a page "busy" forever. */
const LONG_POLL_MS = 10_000;
const MAX_POST_DATA = 100_000;
/** Requests that are open for a shorter time say nothing; their answer is probably on its way. */
const SLOW_MS = 1000;
/** Most requests that are named when a script fails. */
const MAX_SLOW = 5;

/** A request that has not finished. */
interface OpenRequest {
  url: string;
  method: string;
  startedAt: number;
  /** Whether the page asked for data, as opposed to an asset. */
  data: boolean;
  /** Document that made the request. */
  loaderId: string;
}

interface Traffic {
  users: number;
  inFlight: Map<string, OpenRequest>;
  /** When a data request last started or ended. */
  dataChangedAt: number;
  /** When a request of any kind last started or ended. */
  changedAt: number;
  stopListening: () => void;
  /** Settles when the protocol domain is on, which one user does for all. */
  enabled: Promise<unknown>;
}

/**
 * Whether a request is the browser's own question to another site if the page may send what it wants
 * to send. It has the address of the page's request and is answered first, without any data, so a
 * script would take it for the result.
 * @param params Parameters of the event `Network.requestWillBeSent`.
 */
export const isPreflight = (params: { initiator?: { type: string } }): boolean =>
  params.initiator?.type === 'preflight';

const traffic = new Map<number, Traffic>();

/**
 * Receive a tab's network events. The protocol domain stays on while anyone uses it.
 * @param tabId Target tab.
 * @param holder Name for the debugger hold, e.g. `run`.
 * @returns Function that gives up this use.
 */
export async function watchTraffic(tabId: number, holder: string): Promise<() => void> {
  await hold(tabId, holder);
  let entry = traffic.get(tabId);
  if (!entry) {
    const created: Traffic = {
      users: 0,
      inFlight: new Map(),
      dataChangedAt: Date.now(),
      changedAt: Date.now(),
      stopListening: () => undefined,
      enabled: answerOf(
        send(tabId, 'Network.enable', { maxPostDataSize: MAX_POST_DATA }),
        ENABLE_LIMIT_MS,
      ),
    };
    const noteChange = (data: boolean) => {
      created.changedAt = Date.now();
      if (data) created.dataChangedAt = created.changedAt;
    };
    created.stopListening = listen(tabId, (method, params) => {
      if (method === 'Network.requestWillBeSent') {
        const data = DATA_TYPES.has(params.type);
        const { requestId, loaderId, request } = params;
        created.inFlight.set(requestId, {
          url: request.url,
          method: request.method,
          startedAt: Date.now(),
          data,
          loaderId,
        });
        noteChange(data);
      } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
        const request = created.inFlight.get(params.requestId);
        if (!request) return;
        created.inFlight.delete(params.requestId);
        noteChange(request.data);
      } else if (method === 'Page.frameNavigated' && !params.frame.parentId) {
        // Nobody reports the end of requests whose document is gone.
        for (const [id, { loaderId }] of created.inFlight)
          if (loaderId !== params.frame.loaderId) created.inFlight.delete(id);
      }
    });
    entry = created;
    traffic.set(tabId, entry);
  }
  entry.users += 1;
  const current = entry;
  let released = false;
  const stop = () => {
    if (released) return;
    released = true;
    current.users -= 1;
    if (!current.users) {
      current.stopListening();
      if (traffic.get(tabId) === current) traffic.delete(tabId);
      send(tabId, 'Network.disable').catch(() => undefined);
    }
    release(tabId, holder);
  };
  try {
    await current.enabled;
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}

/**
 * How long a tab has had no data request under way. Counting starts when the last one ended,
 * because a page needs a moment to show what it received.
 * @param tabId Target tab.
 * @returns Milliseconds; 0 while requests are open, and when the tab is not being watched.
 */
export function quietTime(tabId: number): number {
  const entry = traffic.get(tabId);
  if (!entry) return 0;
  const busy = pendingRequests(entry).some(({ data }) => data);
  return busy ? 0 : Date.now() - entry.dataChangedAt;
}

/**
 * Requests that a page is waiting for; long polls are left out.
 * @param entry Traffic of a tab.
 */
function pendingRequests(entry: Traffic): OpenRequest[] {
  const now = Date.now();
  return [...entry.inFlight.values()].filter(({ startedAt }) => now - startedAt <= LONG_POLL_MS);
}

/**
 * Tell what a page has been waiting for, for whoever has to decide whether to wait longer. Includes
 * what counts as a long poll elsewhere, because a slow query cannot be told from one.
 * @param tabId Tab that a script works on.
 * @returns One line for each request for data that has been open for some time, the oldest first, with
 *   its address and time; empty when there is none, or the tab is not being watched.
 */
export function slowRequests(tabId: number): string[] {
  const now = Date.now();
  return [...(traffic.get(tabId)?.inFlight.values() ?? [])]
    .filter(({ data, startedAt, url }) => data && now - startedAt >= SLOW_MS && !isPrivateUrl(url))
    .slice(0, MAX_SLOW)
    .map(
      ({ method, url, startedAt }) =>
        `${method} ${redactUrl(url).slice(0, 200)} (${((now - startedAt) / 1000).toFixed(1)}s)`,
    );
}

/** How long the network must be silent to count as idle; the same as in Playwright. */
const NETWORK_IDLE_MS = 500;

/**
 * Wait until a tab has had no request of any kind under way for half a second. Requests that stay
 * open for more than ten seconds are taken for long polls and do not count.
 * @param tabId Target tab, which the run must be watching.
 * @param timeoutMs Time limit.
 * @param signal Abort signal of the current run.
 * @returns Resolves when the network is idle; rejects in the end with the addresses still open, and
 *   at once when the tab cannot be watched because another tool debugs it.
 */
export async function waitForNetworkIdle(
  tabId: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  await poll(
    async () => {
      const entry = traffic.get(tabId);
      if (!entry)
        throw new ToolError(
          '"networkidle" is not available, because the debugger cannot watch this tab. Wait for an element with locator.waitFor() instead',
        );
      const open = pendingRequests(entry);
      if (!open.length && Date.now() - entry.changedAt >= NETWORK_IDLE_MS)
        return { done: true, value: null };
      const list = open.slice(0, 3).map(({ url }) => `\n  ${redactUrl(url).slice(0, 200)}`);
      return {
        done: false,
        why: open.length
          ? `${open.length} request(s) still open:${list.join('')}`
          : 'the page keeps sending requests',
      };
    },
    timeoutMs,
    'wait for "networkidle"',
    signal,
  );
}

chrome.tabs.onRemoved.addListener((tabId) => traffic.delete(tabId));
// The next connection starts with the domain switched off.
chrome.debugger.onDetach.addListener(({ tabId }) => {
  if (tabId !== undefined) traffic.delete(tabId);
});

/** A request as the sandbox receives it. */
export interface RequestData {
  url: string;
  method: string;
  /** Resource type in lower case, such as `fetch`, `document` or `image`. */
  type: string;
  /** Credential headers are hidden. */
  headers: Record<string, string>;
  /** Text sent with the request, complete. */
  body?: string;
}

/**
 * Describe a request for the sandbox.
 * @param request Protocol request.
 * @param type Protocol resource type.
 */
export function requestData(request: any, type: string | undefined): RequestData {
  return {
    url: request.url,
    method: request.method,
    type: (type ?? 'other').toLowerCase(),
    headers: redactHeaders(request.headers),
    body: request.postData,
  };
}

/** A finished response as the sandbox receives it. */
export interface ResponseData {
  request: RequestData;
  status: number;
  /** Credential headers are hidden; the body is what the script asked for and stays complete. */
  headers: Record<string, string>;
  body: string;
  /** Why there was no response after all; the status is 0 then, unless it came before that. */
  failure?: string;
}

/** A body as the protocol delivers it. */
export interface RawBody {
  body: string;
  base64Encoded: boolean;
}

/** Bodies that are being read now, by tab, session and request. */
const readings = new Map<string, Promise<RawBody>>();

/**
 * Get a body from the browser. Everyone who asks for the same one at the same time shares one
 * transfer, because bodies can be large; what they hide in it is up to them.
 * @param tabId Tab that received it; the caller holds the connection.
 * @param requestId Protocol id of the request.
 * @param sessionId Child session the request belongs to.
 * @returns The body; rejects when there is none, as for redirects.
 */
export function readBody(tabId: number, requestId: string, sessionId?: string): Promise<RawBody> {
  const key = `${tabId} ${sessionId ?? ''} ${requestId}`;
  let reading = readings.get(key);
  if (!reading) {
    reading = send<RawBody>(tabId, 'Network.getResponseBody', { requestId }, sessionId).finally(
      () => readings.delete(key),
    );
    readings.set(key, reading);
  }
  return reading;
}

/**
 * Read the body of a finished response.
 * @param tabId Tab that received it; the caller holds the connection.
 * @param requestId Protocol id of the request.
 * @param sessionId Child session the request belongs to.
 * @returns Body text; empty when there is none, as for redirects.
 */
export async function responseBody(
  tabId: number,
  requestId: string,
  sessionId?: string,
): Promise<string> {
  try {
    const reply = await readBody(tabId, requestId, sessionId);
    return reply.base64Encoded ? atob(reply.body) : reply.body;
  } catch {
    return '';
  }
}

interface Expectation {
  /** Matching responses, those that failed included, and when each came. */
  found: { item: ResponseData; at: number }[];
  /** Requests that matched and have not been answered in full, by the browser's id. */
  open: Map<string, Awaited>;
  /** Requests that matched and came to nothing, for the timeout message. */
  failed: string[];
  cancelled: string[];
  /** Addresses of data requests that did not match, for the same. */
  others: string[];
  /** When a request has to be sent to count. Its answer may come later. */
  sentBy: number;
  wake: () => void;
  stop: () => void;
}

const expectations = new Map<string, Expectation>();

/** A request that matched and has not been answered in full. */
interface Awaited extends Omit<ResponseData, 'body'> {
  /** Redirects that led to it, where a predicate may want one of them, see `expectResponses`. */
  earlier: ResponseData[];
}

/**
 * Start watching for responses. Must finish before the action that causes them.
 *
 * The browser goes on with the same request id when a request is redirected, and what it reports
 * then belongs to the next address. A form whose session has ended is redirected to a login page,
 * for example, and the 200 of that page must not look like the answer to the form. So a redirect
 * is an answer of its own, without a body, unless what it leads to matches as well: a script that
 * waits for an address wants the data, not the way there. A predicate can tell them apart, so it is
 * asked about the data first and about the redirects after that, or when there will be no data: when
 * the last request fails, or takes longer than the script waits.
 *
 * A request that the page itself has cancelled is no answer and no failure: search boxes give up the
 * earlier request with every key, and the next one brings what the script waits for. Documents are
 * different, because what becomes a download is reported as cancelled, and nothing comes after it.
 * @param tabId Target tab.
 * @param pattern Which responses to report.
 * @returns Token for `nextResponse` and `forgetResponses`.
 */
export async function expectResponses(tabId: number, pattern?: UrlPattern): Promise<string> {
  const matches = urlMatcher(pattern);
  const anyData = !pattern?.text && pattern?.regex === undefined;
  const open: Expectation['open'] = new Map();
  const release = await watchTraffic(tabId, 'response');
  const expectation: Expectation = {
    found: [],
    open,
    failed: [],
    cancelled: [],
    others: [],
    sentBy: Infinity,
    wake: () => {},
    stop: () => {},
  };
  const report = (item: ResponseData) => {
    expectation.found.push({ item, at: Date.now() });
    expectation.wake();
  };
  const stopListening = listen(tabId, (method, params, sessionId) => {
    if (method === 'Network.requestWillBeSent') {
      if (isPreflight(params)) return;
      const { url, method: verb } = params.request;
      const before = open.get(params.requestId);
      if (!before && Date.now() > expectation.sentBy) return;
      const earlier: ResponseData[] = [];
      if (before && params.redirectResponse) {
        const { status, headers } = params.redirectResponse;
        const { request } = before;
        const redirect = { request, status, headers: redactHeaders(headers), body: '' };
        earlier.push(...before.earlier, redirect);
      }
      open.delete(params.requestId);
      // The user may open a local file in the tab meanwhile.
      const isPrivate = isPrivateUrl(url);
      if (!isPrivate && matches(url) && (!anyData || DATA_TYPES.has(params.type))) {
        const request = requestData(params.request, params.type);
        const answer = { request, status: 0, headers: {} };
        open.set(params.requestId, { ...answer, earlier: anyData ? earlier : [] });
        return;
      }
      earlier.slice(-1).forEach(report);
      if (!isPrivate && DATA_TYPES.has(params.type))
        expectation.others.push(`${verb} ${redactUrl(url)}`);
      return;
    }
    const response = open.get(params?.requestId);
    if (!response) return;
    if (method === 'Network.responseReceived') {
      response.status = params.response.status;
      response.headers = redactHeaders(params.response.headers);
    } else if (method === 'Network.loadingFailed') {
      open.delete(params.requestId);
      const { earlier, ...answer } = response;
      const { method: verb, url, type } = answer.request;
      earlier.forEach(report);
      if (params.canceled && type !== 'document') {
        expectation.cancelled.push(`${verb} ${redactUrl(url)}`);
        // Perhaps nothing is left to wait for.
        expectation.wake();
        return;
      }
      const reason = params.blockedReason ?? params.errorText;
      expectation.failed.push(`${verb} ${redactUrl(url)}: ${reason}`);
      report({ ...answer, body: '', failure: `${verb} ${url} failed: ${reason}` });
    } else if (method === 'Network.loadingFinished') {
      // It stays among the open ones until the script can have it.
      void responseBody(tabId, params.requestId, sessionId).then((body) => {
        open.delete(params.requestId);
        const { earlier, ...answer } = response;
        report({ ...answer, body });
        earlier.forEach(report);
      });
    }
  });
  expectation.stop = () => {
    stopListening();
    release();
  };
  const token = crypto.randomUUID();
  expectations.set(token, expectation);
  return token;
}

/**
 * Get one of the responses that matched since `expectResponses`, waiting for it if necessary.
 * @param token Token from `expectResponses`.
 * @param index Position among the matches, starting at 0.
 * @param timeoutMs Time limit.
 * @param until When the time is over, if it began before this call, because earlier responses did
 *   not satisfy the script.
 * @param signal Abort signal of the current run.
 * @param isPatient Whether the time limit is only for the sending of requests. Whatever was sent by
 *   then is waited for until the script ends: repeating a slow query would only make it slower.
 * @param isJudged Whether a predicate decides about it. It gets requests that failed as well, because
 *   only it knows whether they are what the script waits for.
 * @returns The response; rejects when nothing matched in time, and without a predicate when the
 *   request failed.
 */
export async function nextResponse(
  token: string,
  index: number,
  timeoutMs: number,
  until: number | undefined,
  signal?: AbortSignal,
  isJudged = false,
  isPatient = false,
): Promise<ResponseData> {
  const expectation = expectations.get(token);
  if (!expectation) throw new ToolError('waitForResponse: this wait has already ended');
  const deadline = until ?? Date.now() + timeoutMs;
  if (isPatient) expectation.sentBy = deadline;
  while (expectation.found.length <= index) {
    const remaining = deadline - Date.now();
    // Whatever is under way is waited for further, and what a redirect leads to is the better answer.
    if (remaining <= 0 && !(isPatient && expectation.open.size)) {
      const redirects = [...expectation.open.values()].flatMap(({ earlier }) => earlier.splice(0));
      // They came in time, only what they lead to did not.
      if (redirects.length) {
        expectation.found.push(...redirects.map((item) => ({ item, at: deadline })));
        break;
      }
      throw new ToolError(noResponse(expectation, timeoutMs));
    }
    await new Promise<void>((resolve, reject) => {
      const timer = remaining > 0 ? setTimeout(resolve, remaining) : undefined;
      const onAbort = () => reject(signal!.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      expectation.wake = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      if (signal?.aborted) onAbort();
    });
  }
  const { item: response, at } = expectation.found[index];
  // The script may have asked for it late, because it took long to decide about the one before.
  if (at > deadline && !isPatient) throw new ToolError(noResponse(expectation, timeoutMs));
  if (response.failure && !isJudged) throw new ToolError(`waitForResponse: ${response.failure}`);
  return response;
}

/**
 * Explain a wait that ended without a match.
 * @param expectation The wait.
 * @param timeoutMs Its time limit.
 */
function noResponse(expectation: Expectation, timeoutMs: number): string {
  const { found, open, failed, cancelled, others } = expectation;
  const head = `waitForResponse: no ${found.length ? 'further ' : ''}matching response within ${timeoutMs}ms.`;
  const list = (title: string, lines: string[]) =>
    lines.length
      ? ` ${title}:${[...new Set(lines)]
          .slice(-5)
          .map((line) => `\n  ${line.slice(0, 200)}`)
          .join('')}`
      : '';
  const waiting = [...open.values()].map(
    ({ request }) => `${request.method} ${redactUrl(request.url)}`,
  );
  const seen = [
    list('Not answered yet', waiting),
    list('Failed', failed),
    list('Cancelled by the page', cancelled),
    list('Other requests meanwhile', others),
  ].join('');
  return (
    head + (seen || (found.length ? '' : ' The page sent no data requests; did the action work?'))
  );
}

/**
 * Stop watching for responses.
 * @param token Token from `expectResponses`; unknown ones are ignored.
 */
export function forgetResponses(token: string): void {
  expectations.get(token)?.stop();
  expectations.delete(token);
}
