/**
 * Native messaging host: started by Chrome, one process per browser profile. It serves MCP over
 * HTTP and forwards tool calls to the extension. It ends when Chrome closes the connection.
 */
import {
  RpcPeer,
  RUN_LIMITS,
  runTimeout,
  type BridgeStatus,
  type ExtensionRequests,
  type WireMessage,
} from '@mcp-chrome-pro/protocol';
import { version } from '../package.json';
import { loadConfig } from './config';
import { checkFile, fetchFile, saveFile } from './files';
import { readMessages, writeMessage } from './native-messaging';
import { createHttpServer, listen } from './server';

const RETRY_LISTEN_MS = 3000;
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
    fetchFile,
    checkFile,
    // Loaded on first use; the analysis engine is by far the largest dependency.
    analyzeTrace: async (params: never) => (await import('./trace')).analyzeTrace(params),
  });
  readMessages(process.stdin, (message) => peer.receive(message as WireMessage));
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));

  const server = createHttpServer({
    ...config,
    version,
    isExtensionConnected: () => true,
    callTool: (call) => {
      const budget =
        call.name === 'run'
          ? RUN_LIMITS.queueMs + runTimeout(call.args.timeoutMs) + TRANSPORT_MARGIN_MS
          : TOOL_TIMEOUT_MS;
      return peer.request('tool', call, budget);
    },
    onSessionClosed: (session) =>
      void peer.request('sessionClosed', { session }, 5000).catch(() => undefined),
  });

  const status = (listening: boolean, error?: string): BridgeStatus => ({
    version,
    port: config.port,
    listening,
    error,
  });
  // Another profile may hold the port; take over as soon as it closes.
  for (let reported = false; ;) {
    try {
      await listen(server, config.port);
      send({ kind: 'status', status: status(true) });
      return;
    } catch (error) {
      if (!reported) send({ kind: 'status', status: status(false, (error as Error).message) });
      reported = true;
      await new Promise((resolve) => setTimeout(resolve, RETRY_LISTEN_MS));
    }
  }
}
