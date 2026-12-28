/** Interception of a page's requests with `page.route`. Lasts until the script ends. */
import { hold, listen, release, send } from './debugger';
import { ToolError } from './errors';
import type { Run } from './page-api';
import { isPrivateUrl, refusePrivateUrl } from './private-pages';
import { HIDDEN } from './redact';
import { requestData } from './traffic';
import { urlMatcher, type UrlPattern } from '../url-pattern';

/** Changes to a request that is sent on. */
interface Overrides {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  postData?: string;
}

/** What a route handler decided. */
type Decision =
  | {
      action: 'fulfill';
      status?: number;
      headers?: Record<string, string>;
      contentType?: string;
      body?: string;
    }
  | ({ action: 'continue' } & Overrides)
  | { action: 'fallback' }
  | { action: 'abort'; reason?: string };

/** An intercepted request that waits for a decision. */
interface Paused {
  requestId: string;
  /** Headers with their real values; the script sees credentials as hidden. */
  headers: Record<string, string>;
  /** Set when the answer of the server has arrived because the handler fetched it. */
  answered?: boolean;
  onAnswer?: (params: any) => void;
}

interface Route {
  id: string;
  matches: (url: string) => boolean;
}

/** Interception of one tab by one run. */
interface Interception {
  /** Latest first, because a later route overrides an earlier one. */
  routes: Route[];
  /** Requests by the id of the question the handler was asked. */
  byQuestion: Map<string, Paused>;
}

const interceptions = new WeakMap<Run, Map<number, Interception>>();

/** Playwright's names for network errors, and the protocol's. */
const ABORT_REASONS: Record<string, string> = {
  aborted: 'Aborted',
  accessdenied: 'AccessDenied',
  addressunreachable: 'AddressUnreachable',
  blockedbyclient: 'BlockedByClient',
  blockedbyresponse: 'BlockedByResponse',
  connectionaborted: 'ConnectionAborted',
  connectionclosed: 'ConnectionClosed',
  connectionfailed: 'ConnectionFailed',
  connectionrefused: 'ConnectionRefused',
  connectionreset: 'ConnectionReset',
  failed: 'Failed',
  internetdisconnected: 'InternetDisconnected',
  namenotresolved: 'NameNotResolved',
  timedout: 'TimedOut',
};

/**
 * Encode text for the protocol, which takes bodies as base64.
 * @param text Text, sent as UTF-8.
 */
function toBase64(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Decode a body from the protocol.
 * @param base64 Bytes in base64.
 * @returns The bytes read as UTF-8.
 */
function fromBase64(base64: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)));
}

/** Convert headers to the list the protocol expects. */
const toList = (headers: Record<string, string>) =>
  Object.entries(headers).map(([name, value]) => ({ name, value: String(value) }));

/**
 * Put back credentials that the script saw as hidden and passed on unchanged, as in
 * `route.continue({ headers: { ...route.request().headers(), 'x-test': '1' } })`.
 * @param headers Headers chosen by the script.
 * @param original Headers the page sent.
 */
export function restoreHidden(
  headers: Record<string, string>,
  original: Record<string, string>,
): Record<string, string> {
  const real = new Map(Object.entries(original).map(([k, v]) => [k.toLowerCase(), v]));
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => {
      const known = real.get(name.toLowerCase());
      return [name, String(value).includes(HIDDEN) && known !== undefined ? known : value];
    }),
  );
}

/**
 * Carry out a decision about a paused request. A request that is gone, because its page is, needs
 * no answer.
 * @param tabId Tab the request belongs to.
 * @param paused The request.
 * @param decision What to do; undefined sends the request on unchanged.
 * @param origin Origin header of the request, if any.
 */
async function carryOut(
  tabId: number,
  { requestId, headers, answered }: Paused,
  decision: Decision | undefined,
  origin?: string,
): Promise<void> {
  const act = (method: string, params: object = {}) =>
    send(tabId, `Fetch.${method}`, { requestId, ...params });
  if (decision?.action === 'fulfill') {
    const { status = 200, contentType, body = '' } = decision;
    const own = Object.fromEntries(
      Object.entries(decision.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
    );
    // The body is complete and not compressed any more, whatever a fetched response said.
    delete own['content-encoding'];
    delete own['content-length'];
    if (contentType) own['content-type'] = contentType;
    // A made-up answer to another origin would otherwise be withheld from the page.
    if (origin && !own['access-control-allow-origin']) {
      own['access-control-allow-origin'] = origin;
      own['access-control-allow-credentials'] = 'true';
    }
    await act('fulfillRequest', {
      responseCode: status,
      responseHeaders: toList(own),
      body: toBase64(body),
    });
  } else if (decision?.action === 'abort') {
    const reason = ABORT_REASONS[String(decision.reason ?? 'failed').toLowerCase()] ?? 'Failed';
    await act('failRequest', { errorReason: reason });
  } else if (decision?.action === 'continue' && !answered) {
    const { url, method, postData } = decision;
    if (url !== undefined) refusePrivateUrl(url);
    await act('continueRequest', {
      url,
      method,
      postData: postData === undefined ? undefined : toBase64(postData),
      headers: decision.headers && toList(restoreHidden(decision.headers, headers)),
    });
  } else await act('continueRequest');
}

/**
 * Answer the browser's question whether a page may send a request to another origin. The server
 * would refuse it, but the request itself is going to be answered by the script.
 * @param tabId Tab the request belongs to.
 * @param requestId Protocol id of the preflight request.
 * @param headers Its headers.
 */
async function allowPreflight(
  tabId: number,
  requestId: string,
  headers: Record<string, string>,
): Promise<void> {
  const get = (name: string) =>
    Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  await send(tabId, 'Fetch.fulfillRequest', {
    requestId,
    responseCode: 204,
    responseHeaders: toList({
      'access-control-allow-origin': get('origin') ?? '*',
      'access-control-allow-methods': get('access-control-request-method') ?? '*',
      'access-control-allow-headers': get('access-control-request-headers') ?? '*',
      'access-control-allow-credentials': 'true',
    }),
  });
}

/**
 * Start intercepting a tab for a run.
 * @param run Current run.
 * @param tabId Target tab.
 * @returns The interception, which has no routes yet.
 */
async function intercept(run: Run, tabId: number): Promise<Interception> {
  const interception: Interception = { routes: [], byQuestion: new Map() };
  const pausedById = new Map<string, Paused>();
  /** Requests whose decision is under way; the interception must not end before they are sent on. */
  const deciding = new Set<Promise<void>>();

  /** Ask the routes one after another and carry out the first decision. */
  const decide = async (params: any, paused: Paused): Promise<void> => {
    const { url } = params.request;
    const routes = isPrivateUrl(url) ? [] : interception.routes.filter((r) => r.matches(url));
    const headers: Record<string, string> = params.request.headers;
    const origin = headers.Origin ?? headers.origin;
    if (routes.length && params.request.method === 'OPTIONS') {
      if (Object.keys(headers).some((n) => /^access-control-request-method$/i.test(n)))
        return allowPreflight(tabId, paused.requestId, headers);
    }
    let decision: Decision | undefined;
    for (const { id } of routes) {
      const question = crypto.randomUUID();
      interception.byQuestion.set(question, paused);
      const request = requestData(params.request, params.resourceType);
      decision = await run.events.ask<Decision>(id, { request }, question);
      interception.byQuestion.delete(question);
      if (decision?.action !== 'fallback') break;
    }
    await carryOut(tabId, paused, decision, origin).catch((error) => {
      if (error instanceof ToolError) run.notes.push(`Note: route: ${error.message}`);
      return send(tabId, 'Fetch.continueRequest', { requestId: paused.requestId });
    });
  };

  await hold(tabId, 'route');
  const stopListening = listen(tabId, (method, params, sessionId) => {
    if (method !== 'Fetch.requestPaused' || sessionId) return;
    const known = pausedById.get(params.requestId);
    if (known?.onAnswer) return known.onAnswer(params);
    const paused: Paused = { requestId: params.requestId, headers: params.request.headers };
    pausedById.set(params.requestId, paused);
    const work: Promise<void> = decide(params, paused)
      .catch(() => undefined)
      .finally(() => {
        deciding.delete(work);
        if (pausedById.get(params.requestId) === paused) pausedById.delete(params.requestId);
      });
    deciding.add(work);
  });
  run.defer(async () => {
    // The script has ended, so requests that are still paused go on unchanged.
    await Promise.all(deciding);
    stopListening();
    await send(tabId, 'Fetch.disable').catch(() => undefined);
    release(tabId, 'route');
  });
  await send(tabId, 'Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  return interception;
}

/**
 * Let a listener decide about the requests to some addresses. Requests that no route matches go on
 * as they are.
 * @param run Current run.
 * @param tabId Target tab.
 * @param id Listener id made by the worker; it also names the route.
 * @param pattern Addresses; without one, all.
 */
export async function addRoute(
  run: Run,
  tabId: number,
  id: string,
  pattern?: UrlPattern,
): Promise<void> {
  const tabs = interceptions.get(run) ?? new Map<number, Interception>();
  interceptions.set(run, tabs);
  let interception = tabs.get(tabId);
  if (!interception) {
    interception = await intercept(run, tabId);
    tabs.set(tabId, interception);
  }
  interception.routes.unshift({ id, matches: urlMatcher(pattern) });
}

/**
 * Remove routes.
 * @param run Current run.
 * @param tabId Target tab.
 * @param ids Ids of the routes; unknown ones are ignored.
 */
export function removeRoutes(run: Run, tabId: number, ids: string[]): void {
  const interception = interceptions.get(run)?.get(tabId);
  if (interception) interception.routes = interception.routes.filter((r) => !ids.includes(r.id));
}

/**
 * Send a paused request on and return the server's answer, before the page gets it. The handler
 * still has to decide afterwards.
 * @param run Current run.
 * @param tabId Target tab.
 * @param question Id of the question the handler was asked.
 * @param overrides Changes to the request.
 * @returns Status, headers and body text.
 */
export async function fetchRoute(
  run: Run,
  tabId: number,
  question: string,
  overrides: Overrides = {},
): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  const paused = interceptions.get(run)?.get(tabId)?.byQuestion.get(question);
  if (!paused || paused.answered)
    throw new ToolError('route.fetch: the request is already handled');
  const { requestId } = paused;
  const answer = new Promise<any>((resolve, reject) => {
    paused.onAnswer = resolve;
    run.signal.addEventListener('abort', () => reject(run.signal.reason), { once: true });
  });
  if (overrides.url !== undefined) refusePrivateUrl(overrides.url);
  await send(tabId, 'Fetch.continueRequest', {
    requestId,
    interceptResponse: true,
    url: overrides.url,
    method: overrides.method,
    postData: overrides.postData === undefined ? undefined : toBase64(overrides.postData),
    headers: overrides.headers && toList(restoreHidden(overrides.headers, paused.headers)),
  });
  const params = await answer;
  paused.onAnswer = undefined;
  paused.answered = true;
  if (params.responseErrorReason)
    throw new ToolError(`route.fetch: the request failed: ${params.responseErrorReason}`);
  const headers = Object.fromEntries(
    (params.responseHeaders ?? []).map((h: { name: string; value: string }) => [
      h.name.toLowerCase(),
      h.value,
    ]),
  );
  const body = await send(tabId, 'Fetch.getResponseBody', { requestId }).then(
    (reply) => (reply.base64Encoded ? fromBase64(reply.body) : reply.body),
    // Redirects have no body to read.
    () => '',
  );
  return { status: params.responseStatusCode, headers, body };
}
