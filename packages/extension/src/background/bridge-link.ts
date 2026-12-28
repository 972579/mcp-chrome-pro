/** Native messaging connection to the bridge process. */
import {
  HOST_NAME,
  RpcPeer,
  type BridgeRequests,
  type BridgeStatus,
  type WireMessage,
} from '@mcp-chrome-pro/protocol';

const RETRY_MS = [500, 1000, 2000, 5000, 10_000, 30_000];

/** Connection state shown in the popup. */
export interface LinkState {
  connected: boolean;
  status?: BridgeStatus;
  error?: string;
}

const state: LinkState = { connected: false };
let peer:
  RpcPeer<BridgeRequests & Record<string, { params: unknown; result: unknown }>> | undefined;
let attempts = 0;
/** The next automatic attempt, while there is one. */
let retry: { timer: ReturnType<typeof setTimeout>; run: () => void } | undefined;

/**
 * Current connection state.
 */
export function linkState(): LinkState {
  return state;
}

/**
 * Connect to the bridge and keep reconnecting. An open port also keeps this worker alive.
 * @param handlers Implementations of the requests the bridge sends.
 * @param onLost Called when the connection ends, and with it every MCP session.
 * @param onReady Called once per connection, when the bridge has reported its state.
 */
export function connectBridge(
  handlers: ConstructorParameters<typeof RpcPeer>[1],
  onLost: () => void,
  onReady: () => void,
): void {
  let ready = false;
  const port = chrome.runtime.connectNative(HOST_NAME);
  const current = new RpcPeer<any>((message) => port.postMessage(message), handlers);
  peer = current;
  port.onMessage.addListener((message: WireMessage) => {
    if (message.kind === 'status') {
      attempts = 0;
      Object.assign(state, {
        connected: true,
        status: message.status,
        error: message.status.error,
      });
      // The state is reported again whenever it changes.
      if (!ready) onReady();
      ready = true;
    } else current.receive(message);
  });
  port.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message ?? 'The bridge process ended.';
    current.close(reason);
    peer = undefined;
    onLost();
    Object.assign(state, { connected: false, status: undefined, error: reason });
    const run = () => {
      retry = undefined;
      connectBridge(handlers, onLost, onReady);
    };
    const delay = RETRY_MS[Math.min(attempts, RETRY_MS.length - 1)];
    retry = { timer: setTimeout(run, delay), run };
    attempts += 1;
  });
  port.postMessage({
    kind: 'hello',
    version: chrome.runtime.getManifest().version,
  } satisfies WireMessage);
}

/**
 * Make the next attempt to reach the bridge now instead of later. Does nothing while the bridge is
 * connected or an attempt is under way.
 */
export function reconnectBridge(): void {
  if (!retry) return;
  clearTimeout(retry.timer);
  retry.run();
}

/**
 * Ask the bridge to do something only a local process can, such as writing a file.
 * @param method Request name.
 * @param params Request parameters.
 * @param timeoutMs Time limit.
 */
export function askBridge<M extends keyof BridgeRequests>(
  method: M,
  params: BridgeRequests[M]['params'],
  timeoutMs = 60_000,
): Promise<BridgeRequests[M]['result']> {
  if (!peer) return Promise.reject(new Error('The bridge is not connected.'));
  return peer.request(method, params, timeoutMs) as Promise<BridgeRequests[M]['result']>;
}
