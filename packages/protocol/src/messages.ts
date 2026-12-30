/** Messages exchanged between the bridge process and the extension over native messaging. */

export interface TextContent {
  type: 'text';
  text: string;
}

export interface ImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}

/** MCP tool result produced by the extension and passed through the bridge unchanged. */
export interface ToolResult {
  content: (TextContent | ImageContent)[];
  isError?: boolean;
}

/** One tool call, tagged with the MCP session that made it. */
export interface ToolCall {
  /** Names this call in a later `cancel`; unique among all sessions. */
  id: string;
  session: string;
  name: string;
  args: Record<string, unknown>;
  /** Whether the user wants to see where the time of each call goes. */
  timing?: boolean;
  /** How long the call may take; `RUN_LIMITS.callMs` when the user has not set it. */
  callMs?: number;
}

/** Requests the bridge sends to the extension. */
export interface ExtensionRequests {
  tool: { params: ToolCall; result: ToolResult };
  /** Nobody waits for a call any more. Its script is stopped; unknown ids are ignored. */
  cancel: { params: { id: string }; result: null };
  /** An MCP session ended; its sandbox and state can be dropped. */
  sessionClosed: { params: { session: string }; result: null };
  /** Number of scripts that go on between two calls, so that the bridge does not know of them. */
  unattended: { params: null; result: number };
}

/** What is new in a version: a few short lines, in each language that the popup speaks. */
export interface ReleaseNotes {
  en: string[];
  zh: string[];
}

/** What the bridge found out about newer versions. */
export interface UpdateInfo {
  /** Newest published version; may be the one that is installed. */
  latest: string;
  /** What is new in it; missing when it was published without notes, or by an older bridge. */
  notes?: ReleaseNotes;
  /** Whether the bridge can install it by itself. */
  automatic: boolean;
  /** Command that installs it, for the user when the bridge cannot or did not succeed. */
  command: string;
}

/** Requests the extension sends to the bridge. */
export interface BridgeRequests {
  /** Write bytes to a new file in the bridge's files folder or at the given absolute path. */
  saveFile: {
    params: { name: string; base64: string; directory?: string };
    result: { path: string };
  };
  /** Check that `saveFile` would accept a name, before the content is made. */
  checkTarget: { params: { name: string }; result: null };
  /** Download a public URL to a temp file so it can be used as an upload. */
  fetchFile: { params: { url: string; name?: string }; result: { path: string } };
  /** Resolve and check a local path before Chrome is told to upload it. */
  checkFile: { params: { path: string }; result: { path: string } };
  /** Summarize a saved performance trace. */
  analyzeTrace: { params: { path: string; insight?: string }; result: { text: string } };
  /** Ask npm for the newest version. Changes nothing. */
  checkUpdate: { params: null; result: UpdateInfo };
  /**
   * Install a version of the npm package. Afterwards the bridge ends, to be started anew, and new
   * tool calls are refused until then. While calls are running, nothing happens without `force`;
   * the result then says how many there are.
   */
  update: { params: { version: string; force?: boolean }; result: { running: number } };
}

/** Bridge state shown in the extension popup. */
export interface BridgeStatus {
  version: string;
  port: number;
  listening: boolean;
  error?: string;
  /** Token that clients must send, when the user switched authentication on. */
  token?: string;
  /** Folder that Chrome should load the extension from; older bridges leave it out. */
  extensionDir?: string;
}

export type WireMessage =
  | { kind: 'request'; id: number; method: string; params: unknown }
  | { kind: 'response'; id: number; result?: unknown; error?: string }
  | { kind: 'status'; status: BridgeStatus }
  | { kind: 'hello'; version: string };

type Methods = Record<string, { params: unknown; result: unknown }>;

/**
 * Request/response matching on top of a one-way message channel, used by both ends.
 * `Out` are the requests this side sends.
 */
export class RpcPeer<Out extends Methods> {
  private nextId = 0;
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  /**
   * @param send Delivers one message to the other side.
   * @param handlers Implementations for requests coming from the other side, by method name.
   */
  constructor(
    private readonly send: (message: WireMessage) => void,
    private readonly handlers: Record<string, (params: never) => Promise<unknown>>,
  ) {}

  /**
   * Send a request and wait for its response.
   * @param method Method name.
   * @param params Method parameters.
   * @param timeoutMs Time after which the promise rejects.
   * @param onTimeout Called when that time is over, because the other side still works on the
   *   request and does not know that nobody waits for it any more.
   * @returns The other side's result; rejects with its error message, on timeout or on close.
   */
  request<M extends keyof Out & string>(
    method: M,
    params: Out[M]['params'],
    timeoutMs: number,
    onTimeout?: () => void,
  ): Promise<Out[M]['result']> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
        onTimeout?.();
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ kind: 'request', id, method, params });
    });
  }

  /**
   * Handle a request or response from the other side; other message kinds are ignored.
   * @param message Message received from the channel.
   */
  receive(message: WireMessage): void {
    if (message.kind === 'response') {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error !== undefined) entry.reject(new Error(message.error));
      else entry.resolve(message.result);
    } else if (message.kind === 'request') {
      const { id, method, params } = message;
      const handler = this.handlers[method];
      const run = handler
        ? handler(params as never)
        : Promise.reject(new Error(`Unknown method ${method}`));
      run.then(
        (result) => this.send({ kind: 'response', id, result: result ?? null }),
        (error: unknown) =>
          this.send({
            kind: 'response',
            id,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
    }
  }

  /**
   * Reject every waiting request because the channel is gone.
   * @param reason Error message for the callers.
   */
  close(reason: string): void {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    this.pending.clear();
  }
}
