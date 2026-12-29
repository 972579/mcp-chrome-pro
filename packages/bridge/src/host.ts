/**
 * Native messaging host: started by Chrome, one process per browser profile. It serves MCP over
 * HTTP and forwards tool calls to the extension. It ends when Chrome closes the connection.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  RpcPeer,
  RUN_LIMITS,
  runTimeout,
  type BridgeRequests,
  type BridgeStatus,
  type ExtensionRequests,
  type WireMessage,
} from '@mcp-chrome-pro/protocol';
import { version } from '../package.json';
import { loadConfig, readToken } from './config';
import { extensionVersion, syncExtension } from './extension-folder';
import { checkFile, checkTarget, fetchFile, saveFile } from './files';
import { readMessages, writeMessage } from './native-messaging';
import { configPath, extensionDir } from './paths';
import { createHttpServer, listen } from './server';
import { checkUpdate, installUpdate } from './update';

const RETRY_LISTEN_MS = 3000;
/** How often to look whether the settings file changed. Only the popup waits for this. */
const WATCH_SETTINGS_MS = 1000;
/** Extra time for the extension to report its own timeout before the bridge gives up. */
const TRANSPORT_MARGIN_MS = 15_000;
const TOOL_TIMEOUT_MS = 60_000;
/** How often to look whether another bridge or the command line replaced the extension. */
const WATCH_EXTENSION_MS = 2000;
/** Time for the last answers to be delivered before the process ends. */
const LEAVE_MS = 300;

/**
 * Run the host until Chrome disconnects or a new version was installed. Chrome's extension starts
 * it again after half a second, and then the new version runs. Before anything else the extension's
 * folder is brought to this version, so that the extension can tell whether it has to reload.
 */
export async function runHost(): Promise<void> {
  const config = loadConfig();
  try {
    syncExtension();
  } catch (error) {
    // The bridge works without it. `doctor` and the popup show that the versions differ.
    console.error(`The extension was not updated: ${(error as Error).message}`);
  }
  /** Tool calls that have no answer yet. */
  let running = 0;
  /** Whether npm is replacing this package. */
  let installing = false;
  /** Whether a new version is in place and this process has to make room for it. */
  let leaving = false;
  /** End this process as soon as no call is running and npm, which it started, is done. */
  const leaveWhenIdle = () => {
    if (leaving && !installing && !running) setTimeout(() => process.exit(0), LEAVE_MS);
  };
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
    checkUpdate: () => checkUpdate(),
    update: async ({ version: wanted, force }: BridgeRequests['update']['params']) => {
      if (installing || leaving) throw new Error('An update is already under way.');
      if (running && !force) return { running };
      installing = true;
      try {
        await installUpdate(wanted);
      } finally {
        installing = false;
        leaveWhenIdle();
      }
      // The user agreed to end the calls that are still running, if there are any.
      setTimeout(() => process.exit(0), LEAVE_MS);
      return { running: 0 };
    },
  });
  /** Tell the extension to stop a call that nobody waits for. */
  const cancel = (id: string) => void peer.request('cancel', { id }, 5000).catch(() => undefined);
  readMessages(process.stdin, (message) => peer.receive(message as WireMessage));
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));

  const server = createHttpServer({
    ...config,
    version,
    token: readToken,
    isExtensionConnected: () => true,
    callTool: async (call) => {
      // A script that starts now would be cut off in the middle.
      if (installing || leaving)
        throw new Error('MCP Chrome Pro is being updated. Try again in a minute.');
      const budget =
        call.name === 'run'
          ? RUN_LIMITS.queueMs + runTimeout(call.args.timeoutMs) + TRANSPORT_MARGIN_MS
          : TOOL_TIMEOUT_MS;
      running += 1;
      try {
        // Read for every call, so that switching it on needs no restart of the browser.
        const { timing } = loadConfig();
        // The client is told that the call failed. It must not go on in the user's browser then, and
        // above all it must not start only now.
        return await peer.request('tool', { ...call, timing }, budget, () => cancel(call.id));
      } finally {
        running -= 1;
        leaveWhenIdle();
      }
    },
    onCallCancelled: cancel,
    onSessionClosed: (session) =>
      void peer.request('sessionClosed', { session }, 5000).catch(() => undefined),
  });

  let listening = false;
  /**
   * Tell the extension how things are, for its popup.
   * @param error Why clients cannot connect, if they cannot.
   */
  const report = (error?: string) => {
    const status: BridgeStatus = { version, port: config.port, listening, error, extensionDir };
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
  // Another profile's bridge or `mcp-chrome-pro install` put a different version there. This process
  // still runs the old code, which does not fit to the new extension.
  fs.watchFile(
    path.join(extensionDir, 'manifest.json'),
    { persistent: false, interval: WATCH_EXTENSION_MS },
    () => {
      const present = extensionVersion();
      if (!present || present === version) return;
      leaving = true;
      leaveWhenIdle();
    },
  );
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
