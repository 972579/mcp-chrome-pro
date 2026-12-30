import { defineBackground } from 'wxt/utils/define-background';
import type { ToolCall } from '@mcp-chrome-pro/protocol';
import { connectBridge, linkState, reconnectBridge } from '../background/bridge-link';
import { trackNavigations } from '../background/navigation';
import { unattendedScripts } from '../background/running-scripts';
import { warmUp } from '../background/script-runner';
import { endAllSessions, endSession } from '../background/sessions';
import { callTool, cancelCall } from '../background/tools';
import {
  checkForUpdate,
  installUpdate,
  onBridgeReady,
  updateState,
  type PopupRequest,
  type PopupState,
} from '../background/updater';

export default defineBackground(() => {
  trackNavigations();
  connectBridge(
    {
      tool: (call: ToolCall) => callTool(call),
      cancel: async ({ id }: { id: string }) => cancelCall(id),
      sessionClosed: ({ session }: { session: string }) => endSession(session),
      unattended: async () => unattendedScripts(),
    },
    () => void endAllSessions(),
    () => void onBridgeReady(),
  );
  warmUp();

  // The state contains the token and an update runs a program, so only the popup gets an answer:
  // no page with injected code and no other page of the extension.
  chrome.runtime.onMessage.addListener((message: PopupRequest, sender, sendResponse) => {
    if (sender.url?.split(/[?#]/)[0] !== chrome.runtime.getURL('popup.html')) return;
    if (message === 'reconnect') reconnectBridge();
    else if (message === 'check-update') void checkForUpdate();
    else if (typeof message === 'object') void installUpdate(message.install, message.force);
    sendResponse({ ...linkState(), update: updateState() } satisfies PopupState);
  });
});
