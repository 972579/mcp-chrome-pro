/** The four MCP tools. */
import { runTimeout, type ToolCall, type ToolResult } from '@mcp-chrome-pro/protocol';
import { askBridge } from './bridge-link';
import { messageOf, ToolError } from './errors';
import { refusePrivateUrl } from './private-pages';
import { takeScreenshot } from './screenshot';
import { runScript } from './script-runner';
import { assertSelector, takeSnapshot } from './snapshot';
import { openUrl, rememberTab, requireTab, resolveTab, type TabSpec } from './tabs';

const READ_TIMEOUT_MS = 5000;

type Args = Record<string, any>;

/**
 * One-line description of a tab for results.
 * @param tab Chrome tab.
 * @param note Something the client should know about the choice of the tab; gets its own line.
 */
function heading(tab: chrome.tabs.Tab, note?: string): string {
  return `[tab ${tab.id}] ${tab.title} ${tab.url}${note ? `\n${note}` : ''}`;
}

/**
 * Wrap text as a tool result.
 * @param text Result text.
 */
function textResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }] };
}

const tools: Record<string, (session: string, args: Args) => Promise<ToolResult>> = {
  async run(session, args) {
    if (typeof args.code !== 'string' || !args.code.trim())
      throw new ToolError('code must be a non-empty string');
    const pick = () => resolveTab(session, args.tab as TabSpec, args.url);
    return runScript(session, args.code, pick, runTimeout(args.timeoutMs));
  },

  async snapshot(session, args) {
    if (args.selector !== undefined) assertSelector(args.selector);
    const { tab, note } = await resolveTab(session, args.tab as TabSpec, args.url);
    refusePrivateUrl(tab.url);
    const text = await takeSnapshot({ tabId: tab.id, timeoutMs: READ_TIMEOUT_MS }, args);
    return textResult(`${heading(tab, note)}\n${text}`);
  },

  async screenshot(session, args) {
    const { tab, note } = await resolveTab(session, args.tab as TabSpec, args.url);
    refusePrivateUrl(tab.url);
    if (typeof args.path === 'string') await askBridge('checkTarget', { name: args.path });
    const type = typeof args.path === 'string' && /\.png$/i.test(args.path) ? 'png' : 'jpeg';
    const image = await takeScreenshot(
      { tabId: tab.id, timeoutMs: READ_TIMEOUT_MS },
      { selector: args.selector, fullPage: args.fullPage, type },
    );
    if (typeof args.path !== 'string')
      return { content: [{ type: 'text', text: heading(tab, note) }, image] };
    const { path } = await askBridge('saveFile', { name: args.path, base64: image.data });
    return textResult(`${heading(tab, note)}\nSaved to ${path}`);
  },

  async tabs(session, args) {
    const action = args.action ?? (args.url ? 'open' : 'list');
    if (action === 'list') {
      const tabs = await chrome.tabs.query({});
      return textResult(
        tabs
          .map((tab) => `${tab.active ? '* ' : '  '}${tab.id}  ${tab.title}  ${tab.url}`)
          .join('\n') || 'No open tabs.',
      );
    }
    if (action === 'open') {
      if (typeof args.url !== 'string') throw new ToolError('open needs a url');
      const { tabId, how, note } = await openUrl(session, args.url, { newTab: args.newTab });
      rememberTab(session, tabId);
      const text = `${heading(await requireTab(tabId))} (${how})`;
      return textResult(note ? `${text}\n${note}` : text);
    }
    if (args.tab === undefined) throw new ToolError(`${action} needs a tab`);
    const { tab } = await resolveTab(session, args.tab as TabSpec);
    if (action === 'close') {
      await chrome.tabs.remove(tab.id);
      return textResult(`Closed ${heading(tab)}`);
    }
    if (action === 'activate') {
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return textResult(`Activated ${heading(tab)}`);
    }
    throw new ToolError(`Unknown action "${action}"`);
  },
};

/**
 * Run a tool call. Failures become error results, never rejections.
 * @param call Tool name, arguments and MCP session.
 */
export async function callTool({ session, name, args }: ToolCall): Promise<ToolResult> {
  try {
    const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
    if (!tool) throw new ToolError(`Unknown tool "${name}"`);
    return await tool(session, args ?? {});
  } catch (error) {
    return { ...textResult(`Error: ${messageOf(error)}`), isError: true };
  }
}
