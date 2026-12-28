/** The four MCP tools. */
import { runTimeout, type ToolCall, type ToolResult } from '@mcp-chrome-pro/protocol';
import { askBridge } from './bridge-link';
import { messageOf, ToolError } from './errors';
import { refusePrivateUrl } from './private-pages';
import { takeScreenshot } from './screenshot';
import { runScript } from './script-runner';
import { assertSelector, takeSnapshot } from './snapshot';
import { shortenRepeated } from './snapshot-diff';
import { openUrl, rememberTab, requireTab, resolveTab, type TabSpec } from './tabs';

const READ_TIMEOUT_MS = 5000;

type Args = Record<string, any>;

/** Who makes a call. */
interface Caller {
  /** MCP session id. */
  session: string;
  /** Aborted when the client gives up the call. */
  signal: AbortSignal;
}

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

const tools: Record<string, (caller: Caller, args: Args) => Promise<ToolResult>> = {
  async run({ session, signal }, args) {
    if (typeof args.code !== 'string' || !args.code.trim())
      throw new ToolError('code must be a non-empty string');
    const pick = () => resolveTab(session, args.tab as TabSpec, args.url);
    return runScript(session, args.code, pick, runTimeout(args.timeoutMs), signal);
  },

  async snapshot({ session, signal }, args) {
    if (args.selector !== undefined) assertSelector(args.selector);
    const { tab, note } = await resolveTab(session, args.tab as TabSpec, args.url);
    refusePrivateUrl(tab.url);
    const ctx = { tabId: tab.id, timeoutMs: READ_TIMEOUT_MS, signal };
    const { text, complete } = await takeSnapshot(ctx, args);
    const place = { id: tab.id, url: tab.url ?? '' };
    // The full text is remembered, too, so the next snapshot can be compared with it.
    const shorter = shortenRepeated(session, place, args.selector ?? '', text, complete);
    return textResult(`${heading(tab, note)}\n${args.full ? text : shorter}`);
  },

  async screenshot({ session, signal }, args) {
    const { tab, note } = await resolveTab(session, args.tab as TabSpec, args.url);
    refusePrivateUrl(tab.url);
    if (typeof args.path === 'string') await askBridge('checkTarget', { name: args.path });
    const type = typeof args.path === 'string' && /\.png$/i.test(args.path) ? 'png' : 'jpeg';
    const { selector, fullPage, labels } = args;
    const shot = await takeScreenshot(
      { tabId: tab.id, timeoutMs: READ_TIMEOUT_MS, signal },
      { selector, fullPage, labels, type },
      typeof args.path === 'string',
    );
    const text = [heading(tab, note), shot.note].filter(Boolean).join('\n');
    if (typeof args.path !== 'string') return { content: [{ type: 'text', text }, ...shot.images] };
    const base64 = shot.images[0].data;
    const { path } = await askBridge('saveFile', { name: args.path, base64 });
    return textResult(`${text}\nSaved to ${path}`);
  },

  async tabs({ session }, args) {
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

/** Calls that are running, by id. */
const running = new Map<string, AbortController>();

/**
 * Run a tool call. Failures become error results, never rejections.
 * @param call Tool name, arguments, MCP session and the id for `cancelCall`.
 */
export async function callTool({ id, session, name, args }: ToolCall): Promise<ToolResult> {
  const abort = new AbortController();
  running.set(id, abort);
  try {
    const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
    if (!tool) throw new ToolError(`Unknown tool "${name}"`);
    return await tool({ session, signal: abort.signal }, args ?? {});
  } catch (error) {
    return { ...textResult(`Error: ${messageOf(error)}`), isError: true };
  } finally {
    running.delete(id);
  }
}

/**
 * Stop a call whose client does not wait for it any more. A running script is stopped, one that
 * waits for its turn never starts, and a snapshot stops waiting for its element. Opening a tab is
 * a single step and is not undone.
 * @param id Id of the call; one that has ended is ignored.
 */
export function cancelCall(id: string): void {
  running.get(id)?.abort(new ToolError('The call was cancelled.'));
}
