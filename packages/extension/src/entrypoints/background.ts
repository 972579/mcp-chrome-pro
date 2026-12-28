import { defineBackground } from 'wxt/utils/define-background';
import type { ToolCall } from '@mcp-chrome-pro/protocol';
import { connectBridge, linkState, reconnectBridge } from '../background/bridge-link';
import { trackNavigations } from '../background/navigation';
import { closeSandbox, warmUp } from '../background/script-runner';
import { forgetSession } from '../background/tabs';
import { callTool } from '../background/tools';

export default defineBackground(() => {
  trackNavigations();
  connectBridge({
    tool: (call: ToolCall) => callTool(call),
    async sessionClosed({ session }: { session: string }) {
      forgetSession(session);
      await closeSandbox(session);
    },
  });
  warmUp();

  // Requests of the popup.
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message === 'reconnect') reconnectBridge();
    if (message === 'reconnect' || message === 'link-state') sendResponse(linkState());
  });
});
