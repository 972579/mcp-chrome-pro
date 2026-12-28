/** Requests, responses and routes as scripts see them, with the methods of Playwright's objects. */
import type { RequestData, ResponseData } from '../background/traffic';

type Options = Record<string, any>;

/** A request the page made. */
export class PageRequest {
  /**
   * @param _data What was sent.
   * @param _failure Network error, for requests that failed.
   */
  constructor(
    readonly _data: RequestData,
    readonly _failure?: string,
  ) {}
  url(): string {
    return this._data.url;
  }
  method(): string {
    return this._data.method;
  }
  resourceType(): string {
    return this._data.type;
  }
  /** Headers in lower case; credentials are shown as `[hidden]`. */
  headers(): Record<string, string> {
    return this._data.headers;
  }
  postData(): string | null {
    return this._data.body ?? null;
  }
  postDataJSON(): any {
    return this._data.body === undefined ? null : JSON.parse(this._data.body);
  }
  failure(): { errorText: string } | null {
    return this._failure === undefined ? null : { errorText: this._failure };
  }
  /** What a script sees when it returns or logs the request itself. */
  toJSON(): object {
    const { url, method, body } = this._data;
    return { url, method, body, failure: this._failure };
  }
}

/** Status and headers, which every response has from the start. */
abstract class ResponseHead {
  constructor(readonly _data: Omit<ResponseData, 'body'>) {}
  url(): string {
    return this._data.request.url;
  }
  method(): string {
    return this._data.request.method;
  }
  request(): PageRequest {
    return new PageRequest(this._data.request);
  }
  status(): number {
    return this._data.status;
  }
  ok(): boolean {
    return this._data.status >= 200 && this._data.status < 300;
  }
  headers(): Record<string, string> {
    return this._data.headers;
  }

  /**
   * Parse a body as JSON.
   * @param body Body text.
   * @returns The value; throws with the start of the text when it is not JSON.
   */
  _parse(body: string): any {
    try {
      return JSON.parse(body);
    } catch {
      const start = body.slice(0, 200) || '(empty)';
      throw new Error(`Response of ${this.url()} (${this.status()}) is not JSON: ${start}`);
    }
  }
}

/** A response whose body has already arrived. */
export class PageResponse extends ResponseHead {
  constructor(readonly _full: ResponseData) {
    super(_full);
  }
  text(): string {
    return this._full.body;
  }
  json(): any {
    return this._parse(this._full.body);
  }
  /** What a script sees when it returns or logs the response itself. */
  toJSON(): object {
    const head = { url: this.url(), method: this.method(), status: this.status() };
    try {
      return { ...head, body: JSON.parse(this._full.body) };
    } catch {
      return { ...head, body: this._full.body };
    }
  }
}

/** A response from an event, whose body is read when the script asks for it. */
export class LiveResponse extends ResponseHead {
  /**
   * @param data Status, headers and request.
   * @param _read Reads the body.
   */
  constructor(
    data: Omit<ResponseData, 'body'>,
    readonly _read: () => Promise<string>,
  ) {
    super(data);
  }
  text(): Promise<string> {
    return this._read();
  }
  async json(): Promise<any> {
    return this._parse(await this._read());
  }
  /** What a script sees when it returns or logs the response itself. */
  toJSON(): object {
    return { url: this.url(), method: this.method(), status: this.status() };
  }
}

/** How a route reaches the extension. */
export interface RouteLink {
  /** Send the decision. Later ones for the same request are ignored. */
  decide: (decision: object) => Promise<void>;
  /** Get the server's answer before the page does. */
  fetch: (overrides: object) => Promise<{
    status: number;
    headers: Record<string, string>;
    body: string;
  }>;
}

/**
 * Pick the changes to a request out of Playwright's options.
 * @param options Options of `continue`, `fallback` or `fetch`.
 */
function overrides({ url, method, headers, postData }: Options = {}): object {
  const body = postData !== undefined && typeof postData !== 'string';
  return { url, method, headers, postData: body ? JSON.stringify(postData) : postData };
}

/** An intercepted request that waits for a decision. */
export class Route {
  constructor(
    readonly _request: PageRequest,
    readonly _link: RouteLink,
  ) {}
  request(): PageRequest {
    return this._request;
  }
  /**
   * Answer the request without asking the server.
   * @param options `status`, `headers`, `contentType`, and `body` or `json`. With `response` from
   *   `route.fetch()`, everything not given is taken from it.
   */
  fulfill(options: Options = {}): Promise<void> {
    if (options.path !== undefined)
      throw new Error('route.fulfill: path is not available, pass the content as body or json');
    const base = options.response as PageResponse | undefined;
    const isJson = options.json !== undefined;
    const body = isJson ? JSON.stringify(options.json) : (options.body ?? base?.text() ?? '');
    if (typeof body !== 'string') throw new Error('route.fulfill: body must be text');
    return this._link.decide({
      action: 'fulfill',
      status: options.status ?? base?.status() ?? 200,
      headers: options.headers ?? base?.headers(),
      contentType: options.contentType ?? (isJson ? 'application/json' : undefined),
      body,
    });
  }
  /** Send the request on, with changes if any are given. */
  continue(options?: Options): Promise<void> {
    return this._link.decide({ action: 'continue', ...overrides(options) });
  }
  /** Leave the decision to an earlier route, or send the request on. */
  fallback(): Promise<void> {
    return this._link.decide({ action: 'fallback' });
  }
  /** Let the request fail with one of Playwright's error names. */
  abort(reason?: string): Promise<void> {
    return this._link.decide({ action: 'abort', reason });
  }
  /** Send the request and get the answer, to change it before `fulfill`. */
  async fetch(options?: Options): Promise<PageResponse> {
    const answer = await this._link.fetch(overrides(options));
    return new PageResponse({ request: this._request._data, ...answer });
  }
}
