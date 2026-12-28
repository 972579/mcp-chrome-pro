/**
 * Network activity of tabs that a script works on: whether anything is still loading, and waiting
 * for a particular response.
 */
import { hold, listen, release, send } from './debugger';
import { ToolError } from './errors';
import { isPrivateUrl } from './private-pages';
import { redactHeaders, redactUrl } from './redact';

/** Requests a page makes for data; the rest are assets, which say nothing about its state. */
const DATA_TYPES = new Set(['XHR', 'Fetch', 'Document']);
/** Requests open for longer are long polls, which would keep a page "busy" forever. */
const LONG_POLL_MS = 10_000;
const MAX_POST_DATA = 100_000;

interface Traffic {
  users: number;
  inFlight: Map<string, number>;
  /** When a data request last started or ended. */
  changedAt: number;
  stopListening: () => void;
}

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
      changedAt: Date.now(),
      stopListening: () => undefined,
    };
    created.stopListening = listen(tabId, (method, params) => {
      if (method === 'Network.requestWillBeSent' && DATA_TYPES.has(params.type)) {
        created.inFlight.set(params.requestId, Date.now());
        created.changedAt = Date.now();
      } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
        if (created.inFlight.delete(params.requestId)) created.changedAt = Date.now();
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
    await send(tabId, 'Network.enable', { maxPostDataSize: MAX_POST_DATA });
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
  const now = Date.now();
  const busy = [...entry.inFlight.values()].some((startedAt) => now - startedAt <= LONG_POLL_MS);
  return busy ? 0 : now - entry.changedAt;
}

chrome.tabs.onRemoved.addListener((tabId) => traffic.delete(tabId));

/** Which responses to wait for: a part of the address, a glob, or a regular expression. */
export interface ResponsePattern {
  text?: string;
  regex?: string;
  flags?: string;
}

/** A finished response as the sandbox receives it. */
export interface ResponseData {
  url: string;
  method: string;
  status: number;
  /** Credential headers are hidden; the body is what the script asked for and stays complete. */
  headers: Record<string, string>;
  body: string;
}

interface Expectation {
  found: (ResponseData | { error: string })[];
  /** Addresses of data requests that did not match, for the timeout message. */
  others: string[];
  wake: () => void;
  stop: () => void;
}

const expectations = new Map<string, Expectation>();

/**
 * Build the address test of a pattern.
 * @param pattern Pattern from the script; without one, every data request matches.
 * @returns Test function.
 */
export function urlMatcher(pattern: ResponsePattern = {}): (url: string) => boolean {
  if (pattern.regex !== undefined) {
    // A sticky or global expression would remember its position between addresses.
    const regex = new RegExp(pattern.regex, pattern.flags?.replace(/[gy]/g, ''));
    return (url) => regex.test(url);
  }
  const text = pattern.text ?? '';
  if (!text.includes('*')) return (url) => url.includes(text);
  const source = text
    .split(/(\*+)/)
    .map((part) => {
      if (/^\*+$/.test(part)) return part.length > 1 ? '.*' : '[^/]*';
      return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  const regex = new RegExp(source);
  return (url) => regex.test(url);
}

/**
 * Start watching for responses. Must finish before the action that causes them.
 * @param tabId Target tab.
 * @param pattern Which responses to report.
 * @returns Token for `nextResponse` and `forgetResponses`.
 */
export async function expectResponses(tabId: number, pattern?: ResponsePattern): Promise<string> {
  const matches = urlMatcher(pattern);
  const anyData = !pattern?.text && pattern?.regex === undefined;
  const open = new Map<string, Omit<ResponseData, 'body'>>();
  const release = await watchTraffic(tabId, 'response');
  const expectation: Expectation = { found: [], others: [], wake: () => {}, stop: () => {} };
  const report = (item: ResponseData | { error: string }) => {
    expectation.found.push(item);
    expectation.wake();
  };
  const stopListening = listen(tabId, (method, params, sessionId) => {
    if (method === 'Network.requestWillBeSent') {
      const { url, method: verb } = params.request;
      // The user may open a local file in the tab meanwhile.
      if (isPrivateUrl(url)) return;
      if (matches(url) && (!anyData || DATA_TYPES.has(params.type))) {
        open.set(params.requestId, { url, method: verb, status: 0, headers: {} });
      } else if (DATA_TYPES.has(params.type)) expectation.others.push(`${verb} ${redactUrl(url)}`);
      return;
    }
    const request = open.get(params?.requestId);
    if (!request) return;
    if (method === 'Network.responseReceived') {
      request.status = params.response.status;
      request.headers = redactHeaders(params.response.headers);
    } else if (method === 'Network.loadingFailed') {
      open.delete(params.requestId);
      const reason = params.blockedReason ?? params.errorText;
      report({ error: `${request.method} ${request.url} failed: ${reason}` });
    } else if (method === 'Network.loadingFinished') {
      open.delete(params.requestId);
      send(tabId, 'Network.getResponseBody', { requestId: params.requestId }, sessionId).then(
        ({ body, base64Encoded }) =>
          report({ ...request, body: base64Encoded ? atob(body) : body }),
        // Redirects and empty responses have no body to read.
        () => report({ ...request, body: '' }),
      );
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
 * @param signal Abort signal of the current run.
 * @returns The response; rejects when the request failed or nothing matched in time.
 */
export async function nextResponse(
  token: string,
  index: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ResponseData> {
  const expectation = expectations.get(token);
  if (!expectation) throw new ToolError('waitForResponse: this wait has already ended');
  const deadline = Date.now() + timeoutMs;
  while (expectation.found.length <= index) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ToolError(noResponse(expectation, timeoutMs));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, remaining);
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
  const response = expectation.found[index];
  if ('error' in response) throw new ToolError(`waitForResponse: ${response.error}`);
  return response;
}

/**
 * Explain a wait that ended without a match.
 * @param expectation The wait.
 * @param timeoutMs Its time limit.
 */
function noResponse({ found, others }: Expectation, timeoutMs: number): string {
  const head = `waitForResponse: no ${found.length ? 'further ' : ''}matching response within ${timeoutMs}ms.`;
  if (!others.length) return `${head} The page sent no data requests; did the action work?`;
  const list = [...new Set(others)].slice(-5).map((line) => `\n  ${line.slice(0, 200)}`);
  return `${head} Other requests meanwhile:${list.join('')}`;
}

/**
 * Stop watching for responses.
 * @param token Token from `expectResponses`; unknown ones are ignored.
 */
export function forgetResponses(token: string): void {
  expectations.get(token)?.stop();
  expectations.delete(token);
}
