/**
 * Native messaging host: started by Chrome, one process per browser profile. It serves MCP over
 * HTTP and forwards tool calls to the extension. It ends when Chrome closes the connection.
 */
import fs from 'node:fs';
import {
  RpcPeer,
  RUN_LIMITS,
  runTimeout,
  type BridgeStatus,
  type ExtensionRequests,
  type WireMessage,
} from '@mcp-chrome-pro/protocol';
import { version } from '../package.json';
import { loadConfig, readToken } from './config';
import { checkFile, checkTarget, fetchFile, saveFile } from './files';
import { readMessages, writeMessage } from './native-messaging';
import { configPath } from './paths';
import { createHttpServer, listen } from './server';

const RETRY_LISTEN_MS = 3000;
/** How often to look whether the settings file changed. Only the popup waits for this. */
const WATCH_SETTINGS_MS = 1000;
/** Extra time for the extension to report its own timeout before the bridge gives up. */
const TRANSPORT_MARGIN_MS = 15_000;
const TOOL_TIMEOUT_MS = 60_000;

/**
 * Run the host until Chrome disconnects.
 */
export async function runHost(): Promise<void> {
  const config = loadConfig();
  const send = (message: WireMessage) => writeMessage(process.stdout, message);
  const peer = new RpcPeer<
    ExtensionRequests & Record<string, { params: unknown; result: unknown }>
  >(send, {
    saveFile,
    checkTarget,
    fetchFile,
    // Not passed on directly, so nothing but the settings can say which folders are allowed.
    checkFile: (params: { path: string }) => checkFile(params),
    // Loaded on first use; the analysis engine is by far the largest dependency.
    analyzeTrace: async (params: never) => (await import('./trace')).analyzeTrace(params),
  });
  readMessages(process.stdin, (message) => peer.receive(message as WireMessage));
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));

  const server = createHttpServer({
    ...config,
    version,
    token: readToken,
    isExtensionConnected: () => true,
    callTool: (call) => {
      const budget =
        call.name === 'run'
          ? RUN_LIMITS.queueMs + runTimeout(call.args.timeoutMs) + TRANSPORT_MARGIN_MS
          : TOOL_TIMEOUT_MS;
      return peer.request('tool', call, budget);
    },
    onCallCancelled: (id) => void peer.request('cancel', { id }, 5000).catch(() => undefined),
    onSessionClosed: (session) =>
      void peer.request('sessionClosed', { session }, 5000).catch(() => undefined),
  });

  let listening = false;
  /**
   * Tell the extension how things are, for its popup.
   * @param error Why clients cannot connect, if they cannot.
   */
  const report = (error?: string) => {
    const status: BridgeStatus = { version, port: config.port, listening, error };
    try {
      status.token = readToken();
    } catch (problem) {
      Object.assign(status, { listening: false, error: (problem as Error).message });
    }
    send({ kind: 'status', status });
  };
  // The popup shows the token as part of the settings to copy, so it must hear of a new one.
  fs.watchFile(configPath, { persistent: false, interval: WATCH_SETTINGS_MS }, () => {
    if (listening) report();
  });
  // Another profile may hold the port; take over as soon as it closes.
  for (let reported = false; ;) {
    try {
      await listen(server, config.port);
      listening = true;
      report();
      return;
    } catch (error) {
      if (!reported) report((error as Error).message);
      reported = true;
      await new Promise((resolve) => setTimeout(resolve, RETRY_LISTEN_MS));
    }
  }
}
