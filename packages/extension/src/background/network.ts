/** Recording of a page's network requests. */
import { listen, send } from './debugger';
import { ToolError } from './errors';
import { watchTraffic } from './traffic';

export interface NetworkOptions {
  /** Regular expression for addresses. */
  url?: string;
  /** Resource types such as `xhr`, `fetch`, `document`, `script`; `all` for everything. */
  types?: string[] | 'all';
}

export interface NetworkResultOptions {
  /** Include response bodies of XHR, fetch and document requests. */
  bodies?: boolean;
  /** Regular expression for address or body. */
  search?: string;
  limit?: number;
}

interface RequestRecord {
  method: string;
  url: string;
  type: string;
  status?: number;
  error?: string;
  mimeType?: string;
  ms?: number;
  bytes?: number;
  requestHeaders: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  body?: string;
  startedAt: number;
}

interface Recorder {
  requests: Map<string, RequestRecord>;
  bodies: Set<Promise<unknown>>;
  stop: () => void;
}

const MAX_REQUESTS = 1000;
const MAX_BODY_CHARS = 100_000;
/** Types that carry an application's data; assets are left out unless asked for. */
const DEFAULT_TYPES = ['xhr', 'fetch', 'document', 'websocket', 'eventsource', 'other', 'ping'];
const BODY_TYPES = ['xhr', 'fetch', 'document'];
/** Headers that would hand the user's sign-in to the model. */
const SECRET_HEADERS =
  /^(cookie|set-cookie|authorization|proxy-authorization|x-csrf-token|x-xsrf-token|x-api-key)$/i;

const recorders = new Map<number, Recorder>();
chrome.tabs.onRemoved.addListener((tabId) => recorders.delete(tabId));

/**
 * Hide credential headers.
 * @param headers Headers from the protocol.
 */
export function redactHeaders(headers: Record<string, string> = {}): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name.toLowerCase(),
      SECRET_HEADERS.test(name) ? '[hidden]' : value,
    ]),
  );
}

/**
 * Start recording. Recording goes on across script runs until `stopNetwork`; a second start
 * discards what was recorded so far.
 * @param tabId Target tab.
 * @param options Address and type filters.
 */
export async function startNetwork(tabId: number, options: NetworkOptions = {}): Promise<void> {
  recorders.get(tabId)?.stop();
  const pattern = options.url ? new RegExp(options.url, 'i') : undefined;
  const types =
    options.types === 'all'
      ? undefined
      : (options.types ?? DEFAULT_TYPES).map((type) => type.toLowerCase());
  const requests: Recorder['requests'] = new Map();
  const bodies: Recorder['bodies'] = new Set();
  const stopWatching = await watchTraffic(tabId, 'network');
  const stopListening = listen(tabId, (method, params, sessionId) => {
    if (method === 'Network.requestWillBeSent') {
      const type = String(params.type ?? 'Other').toLowerCase();
      if ((types && !types.includes(type)) || (pattern && !pattern.test(params.request.url)))
        return;
      if (requests.size >= MAX_REQUESTS) requests.delete(requests.keys().next().value!);
      requests.set(params.requestId, {
        method: params.request.method,
        url: params.request.url,
        type,
        requestHeaders: redactHeaders(params.request.headers),
        requestBody: params.request.postData?.slice(0, MAX_BODY_CHARS),
        startedAt: params.timestamp,
      });
      return;
    }
    const record = requests.get(params?.requestId);
    if (!record) return;
    if (method === 'Network.responseReceived') {
      record.status = params.response.status;
      record.mimeType = params.response.mimeType;
      record.responseHeaders = redactHeaders(params.response.headers);
    } else if (method === 'Network.loadingFailed') {
      record.error = params.blockedReason ?? params.errorText;
      record.ms = Math.round((params.timestamp - record.startedAt) * 1000);
    } else if (method === 'Network.loadingFinished') {
      record.ms = Math.round((params.timestamp - record.startedAt) * 1000);
      record.bytes = params.encodedDataLength;
      if (!BODY_TYPES.includes(record.type)) return;
      // Read at once: the browser drops bodies when the page navigates.
      const body = send(
        tabId,
        'Network.getResponseBody',
        { requestId: params.requestId },
        sessionId,
      )
        .then((result) => {
          record.body = result.base64Encoded
            ? `[${result.body.length} base64 characters]`
            : result.body.slice(0, MAX_BODY_CHARS);
        })
        .catch(() => undefined)
        .finally(() => bodies.delete(body));
      bodies.add(body);
    }
  });
  recorders.set(tabId, {
    requests,
    bodies,
    stop: () => {
      stopListening();
      recorders.delete(tabId);
      stopWatching();
    },
  });
}

/**
 * Stop recording and return the requests.
 * @param tabId Target tab.
 * @param options Bodies, text filter and limit.
 * @returns Requests in the order they were sent, without credentials in their headers. Requests
 *   still under way are marked `pending`, so a missing body is not mistaken for an empty one.
 */
export async function stopNetwork(
  tabId: number,
  options: NetworkResultOptions = {},
): Promise<object[]> {
  const recorder = recorders.get(tabId);
  if (!recorder)
    throw new ToolError(
      'Network recording is not running on this tab. Call page.network.start() first.',
    );
  await Promise.all(recorder.bodies);
  recorder.stop();
  const search = options.search ? new RegExp(options.search, 'i') : undefined;
  return [...recorder.requests.values()]
    .filter((r) => !search || search.test(r.url) || (r.body !== undefined && search.test(r.body)))
    .slice(-(options.limit ?? 100))
    .map(({ startedAt: _startedAt, body, requestHeaders, responseHeaders, ...record }) => {
      const pending = record.ms === undefined ? { pending: true } : {};
      return options.bodies
        ? { ...record, ...pending, requestHeaders, responseHeaders, body }
        : { ...record, ...pending };
    });
}

/** Options of `page.request`. */
export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeout?: number;
}

/**
 * Build the page-side source of a request made with the page's cookies.
 * @param url Address, absolute or relative to the page.
 * @param options Method, headers, body and timeout. An object body is sent as JSON.
 * @returns Expression evaluating to `{status, ok, url, headers, body}`.
 */
export function requestExpression(url: string, options: RequestOptions = {}): string {
  const json =
    options.body !== undefined && options.body !== null && typeof options.body !== 'string';
  const init = {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers: { ...(json ? { 'content-type': 'application/json' } : {}), ...options.headers },
    body: json ? JSON.stringify(options.body) : (options.body ?? undefined),
    credentials: 'include',
  };
  return `(async () => {
    const response = await fetch(${JSON.stringify(url)}, { ...${JSON.stringify(init)}, signal: AbortSignal.timeout(${options.timeout ?? 20_000}) });
    const text = await response.text();
    let body = text;
    if (/json/i.test(response.headers.get('content-type') ?? '')) try { body = JSON.parse(text); } catch {}
    return { status: response.status, ok: response.ok, url: response.url, headers: Object.fromEntries(response.headers), body };
  })()`;
}
