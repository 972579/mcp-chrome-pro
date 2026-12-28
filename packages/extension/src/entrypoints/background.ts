import { defineBackground } from 'wxt/utils/define-background';
import type { ToolCall } from '@mcp-chrome-pro/protocol';
import { connectBridge, linkState, reconnectBridge } from '../background/bridge-link';
import { trackNavigations } from '../background/navigation';
import { Recordings } from '../background/recordings';
import { closeSandbox, warmUp } from '../background/script-runner';
import { forgetShown } from '../background/snapshot-diff';
import { forgetSession } from '../background/tabs';
import { callTool, cancelCall } from '../background/tools';

export default defineBackground(() => {
  trackNavigations();
  connectBridge(
    {
      tool: (call: ToolCall) => callTool(call),
      cancel: async ({ id }: { id: string }) => cancelCall(id),
      async sessionClosed({ session }: { session: string }) {
        forgetSession(session);
        forgetShown(session);
        // Stops the session's script first, so it cannot start another recording afterwards.
        const closed = closeSandbox(session);
        Recordings.end(session);
        await closed;
      },
    },
    () => Recordings.end(),
  );
  warmUp();

  // Requests of the popup. The state contains the token, so pages with injected code get no answer.
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return;
    if (message === 'reconnect') reconnectBridge();
    if (message === 'reconnect' || message === 'link-state') sendResponse(linkState());
  });
});
