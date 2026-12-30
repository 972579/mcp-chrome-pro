/** The four MCP tools. */
import { RUN_LIMITS, runTimeout, type ToolCall, type ToolResult } from '@mcp-chrome-pro/protocol';
import { askBridge } from './bridge-link';
import { messageOf, ToolError } from './errors';
import { refusePrivateUrl } from './private-pages';
import { takeScreenshot } from './screenshot';
import { CANCELLED, resumeScript, startScript, stopScript } from './running-scripts';
import { runScript, type PickTab } from './script-runner';
import { noteSession } from './sessions';
import { assertSelector, takeSnapshot } from './snapshot';
import { shortenRepeated } from './snapshot-diff';
import { Step, Timings } from './steps';
import { beginChoice, openUrl, rememberTab, requireTab, resolveTab, type TabSpec } from './tabs';

const READ_TIMEOUT_MS = 5000;

type Args = Record<string, any>;

/** Who makes a call. */
interface Caller {
  /** MCP session id. */
  session: string;
  /** Aborted when the client gives up the call. */
  signal: AbortSignal;
  /** Adds up what the call waits for. */
  timings: Timings;
  /** When the call has to end. Only scripts take so long that they look at it. */
  until: number;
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
  async run({ session, signal, timings, until }, args) {
    const { code, resume, stop } = args;
    const given = [code, resume, stop].filter((value) => value !== undefined);
    if (given.length !== 1 || typeof given[0] !== 'string' || !given[0].trim())
      throw new ToolError(
        'run needs exactly one of these, as a text that is not empty: code, resume or stop',
      );
    const call = { session, signal, until };
    if (resume !== undefined) return resumeScript(call, resume);
    if (stop !== undefined) return stopScript(call, stop);
    const pick: PickTab = (ended, sentAt) =>
      resolveTab(session, args.tab as TabSpec, args.url, {
        signal: ended,
        isTentative: true,
        sentAt,
      });
    const timeoutMs = runTimeout(args.timeoutMs);
    return startScript(call, (control) =>
      runScript(session, code, pick, timeoutMs, control, timings),
    );
  },

  async snapshot({ session, signal, timings }, args) {
    if (args.selector !== undefined) assertSelector(args.selector);
    const picking = resolveTab(session, args.tab as TabSpec, args.url, {
      signal,
      avoidRunning: true,
    });
    const { tab, note } = await timings.measure('the tab', picking);
    refusePrivateUrl(tab.url);
    const step = new Step('snapshot', timings);
    const ctx = { tabId: tab.id, timeoutMs: READ_TIMEOUT_MS, signal, step };
    const snapshot = await takeSnapshot(ctx, args);
    const place = { id: tab.id, url: tab.url ?? '' };
    // The full text is remembered, too, so the next snapshot can be compared with it.
    const shorter = shortenRepeated(session, place, args.selector ?? '', snapshot);
    return textResult(`${heading(tab, note)}\n${args.full ? snapshot.text : shorter}`);
  },

  async screenshot({ session, signal, timings }, args) {
    const picking = resolveTab(session, args.tab as TabSpec, args.url, {
      signal,
      avoidRunning: true,
    });
    const { tab, note } = await timings.measure('the tab', picking);
    refusePrivateUrl(tab.url);
    if (typeof args.path === 'string') await askBridge('checkTarget', { name: args.path });
    const type = typeof args.path === 'string' && /\.png$/i.test(args.path) ? 'png' : 'jpeg';
    const { selector, fullPage, labels } = args;
    const shot = await takeScreenshot(
      { tabId: tab.id, timeoutMs: READ_TIMEOUT_MS, signal, step: new Step('screenshot', timings) },
      { selector, fullPage, labels, type },
      typeof args.path === 'string',
    );
    const text = [heading(tab, note), shot.note].filter(Boolean).join('\n');
    if (typeof args.path !== 'string') return { content: [{ type: 'text', text }, ...shot.images] };
    const base64 = shot.images[0].data;
    const { path } = await askBridge('saveFile', { name: args.path, base64 });
    return textResult(`${text}\nSaved to ${path}`);
  },

  async tabs({ session, signal }, args) {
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
      const choice = beginChoice();
      const opening = openUrl(session, args.url, {
        newTab: args.newTab,
        signal,
        avoidRunning: true,
      });
      const { tabId, how, note } = await opening;
      rememberTab(session, tabId, choice);
      const text = `${heading(await requireTab(tabId))} (${how})`;
      return textResult(note ? `${text}\n${note}` : text);
    }
    if (args.tab === undefined) throw new ToolError(`${action} needs a tab`);
    const { tab } = await resolveTab(session, args.tab as TabSpec, undefined, { signal });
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
 * @param call Tool name, arguments, MCP session, the id for `cancelCall`, whether to add where the
 *   time went, and how long the call may take.
 */
export async function callTool({
  id,
  session,
  name,
  args,
  timing,
  callMs = RUN_LIMITS.callMs,
}: ToolCall): Promise<ToolResult> {
  const until = Date.now() + callMs;
  const abort = new AbortController();
  running.set(id, abort);
  noteSession(session);
  const timings = new Timings();
  try {
    const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
    if (!tool) throw new ToolError(`Unknown tool "${name}"`);
    const result = await tool({ session, signal: abort.signal, timings, until }, args ?? {});
    if (!timing) return result;
    // The result of a script may be asked for again, so nothing is added to it.
    return { ...result, content: [...result.content, ...textResult(timings.describe()).content] };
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
  running.get(id)?.abort(new ToolError(CANCELLED));
}
