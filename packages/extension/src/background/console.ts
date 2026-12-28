/** Console messages and uncaught errors of a page. */
import { hold, listen, release, send } from './debugger';

export interface ConsoleOptions {
  /** Lowest level to return: error, warning, or log for everything. */
  level?: 'error' | 'warning' | 'log';
  search?: string;
  limit?: number;
  /** Hide everything up to now from later calls. */
  clear?: boolean;
}

export interface ConsoleMessage {
  level: string;
  text: string;
  source?: string;
  time: string;
  count?: number;
}

const SEVERITY: Record<string, number> = { error: 2, assert: 2, warning: 1 };

/**
 * Per tab: messages up to this time were cleared. Always the timestamp of a message, never our own
 * clock, because the page's timestamps can be a few milliseconds off.
 */
const clearedAt = new Map<number, number>();
chrome.tabs.onRemoved.addListener((tabId) => clearedAt.delete(tabId));

/**
 * Render a console argument.
 * @param arg Protocol RemoteObject.
 */
function renderArgument(arg: any): string {
  if (arg.type === 'string') return arg.value;
  if ('value' in arg) return JSON.stringify(arg.value);
  if (arg.unserializableValue) return arg.unserializableValue;
  const properties = arg.preview?.properties;
  if (properties && arg.subtype !== 'error') {
    const items = properties
      .map((p: any) => (arg.subtype === 'array' ? p.value : `${p.name}: ${p.value}`))
      .join(', ');
    const more = arg.preview.overflow ? ', …' : '';
    return arg.subtype === 'array' ? `[${items}${more}]` : `{${items}${more}}`;
  }
  return arg.description ?? arg.type;
}

/** Most recent messages considered per call. */
const MAX_MESSAGES = 500;
/** Longest rendering of one logged object. */
const MAX_OBJECT_CHARS = 2000;

/**
 * Render the arguments of a console call. Replayed messages carry no object previews, so objects
 * are read from the page while the protocol still holds on to them.
 * @param tabId Tab the message comes from.
 * @param args Protocol RemoteObjects.
 */
async function renderArguments(tabId: number, args: any[]): Promise<string> {
  const parts = args.map(async (arg) => {
    if (
      arg.type !== 'object' ||
      !arg.objectId ||
      arg.preview ||
      arg.subtype === 'error' ||
      arg.subtype === 'node'
    )
      return renderArgument(arg);
    const { result } = await send(tabId, 'Runtime.callFunctionOn', {
      objectId: arg.objectId,
      functionDeclaration:
        'function () { try { return JSON.stringify(this); } catch { return undefined; } }',
      returnByValue: true,
    });
    return typeof result.value === 'string'
      ? result.value.slice(0, MAX_OBJECT_CHARS)
      : renderArgument(arg);
  });
  return (await Promise.all(parts)).join(' ');
}

/**
 * Location of a message, without the noise of a whole stack.
 * @param frame First call frame, or an object with url and line.
 */
function location(frame: any): string | undefined {
  return frame?.url ? `${frame.url}:${(frame.lineNumber ?? 0) + 1}` : undefined;
}

/**
 * Read the page's console. The browser keeps past messages and replays them when the protocol
 * domains are enabled, so nothing has to be recorded beforehand.
 * @param tabId Target tab.
 * @param options Level, text filter, limit and clearing.
 * @returns Messages in order; repeated ones are merged with a count.
 */
export async function readConsole(
  tabId: number,
  options: ConsoleOptions = {},
): Promise<ConsoleMessage[]> {
  const found: { level: string; text: string; args?: any[]; source?: string; at: number }[] = [];
  await hold(tabId, 'console');
  const stop = listen(tabId, (method, params) => {
    if (method === 'Runtime.consoleAPICalled') {
      found.push({
        level:
          params.type === 'warning' || params.type === 'error' || params.type === 'assert'
            ? params.type
            : 'log',
        text: '',
        args: params.args,
        source: location(params.stackTrace?.callFrames?.[0]),
        at: params.timestamp,
      });
    } else if (method === 'Runtime.exceptionThrown') {
      const { exception, text, url, lineNumber, stackTrace } = params.exceptionDetails;
      found.push({
        level: 'error',
        text: exception?.description ?? (exception ? `${text} ${renderArgument(exception)}` : text),
        source: location(stackTrace?.callFrames?.[0] ?? { url, lineNumber }),
        at: params.timestamp,
      });
    } else if (method === 'Log.entryAdded') {
      const { level, text, url, lineNumber, timestamp } = params.entry;
      found.push({
        level: level === 'verbose' || level === 'info' ? 'log' : level,
        text,
        source: location({ url, lineNumber: (lineNumber ?? 1) - 1 }),
        at: timestamp,
      });
    }
  });
  try {
    // Past messages are delivered before these commands return.
    await Promise.all([send(tabId, 'Runtime.enable'), send(tabId, 'Log.enable')]);
    await Promise.all(
      found.slice(-MAX_MESSAGES).map(async (message) => {
        if (message.args)
          message.text = await renderArguments(tabId, message.args).catch(() =>
            message.args!.map(renderArgument).join(' '),
          );
      }),
    );
    await Promise.all([send(tabId, 'Runtime.disable'), send(tabId, 'Log.disable')]);
  } finally {
    stop();
    release(tabId, 'console');
  }

  const since = clearedAt.get(tabId) ?? 0;
  if (options.clear) clearedAt.set(tabId, Math.max(since, ...found.map(({ at }) => at)));
  const lowest = SEVERITY[options.level ?? ''] ?? 0;
  const filter = options.search ? new RegExp(options.search, 'i') : undefined;
  const merged: (ConsoleMessage & { count: number })[] = [];
  for (const { level, text, source, at } of found
    .slice(-MAX_MESSAGES)
    .sort((a, b) => a.at - b.at)) {
    // Other extensions' content scripts log into the page's console, too.
    if (source?.startsWith('chrome-extension://')) continue;
    if (at <= since || (SEVERITY[level] ?? 0) < lowest || (filter && !filter.test(text))) continue;
    const last = merged.at(-1);
    if (last && last.text === text && last.level === level) last.count += 1;
    else
      merged.push({
        level,
        text,
        source,
        time: new Date(at).toISOString().slice(11, 23),
        count: 1,
      });
  }
  return merged
    .slice(-(options.limit ?? 100))
    .map(({ count, ...message }) => (count > 1 ? { ...message, count } : message));
}
