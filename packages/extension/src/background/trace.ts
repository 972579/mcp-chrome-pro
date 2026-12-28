/** Performance traces, as recorded by DevTools' Performance panel. */
import { askBridge } from './bridge-link';
import { sleep } from './clock';
import { hold, listen, release, send } from './debugger';
import { ToolError } from './errors';
import { mark, waitForNavigation } from './navigation';

/** Time recorded after the load event of a reload. */
const PAINT_MS = 700;

const CATEGORIES = [
  '-*',
  'blink.console',
  'blink.user_timing',
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.invalidationTracking',
  'disabled-by-default-devtools.timeline.frame',
  'disabled-by-default-devtools.timeline.stack',
  'disabled-by-default-v8.cpu_profiler',
  'latencyInfo',
  'loading',
  'disabled-by-default-lighthouse',
  'v8.execute',
  'v8',
];

interface Recording {
  events: unknown[];
  complete: Promise<void>;
  stopListening: () => void;
}

const recordings = new Map<number, Recording>();
chrome.tabs.onRemoved.addListener((tabId) => recordings.delete(tabId));

/**
 * Start a trace. It goes on across script runs until `stopTrace`.
 * @param tabId Target tab.
 * @param options `reload` loads the page again, to measure how it starts.
 */
export async function startTrace(tabId: number, options: { reload?: boolean } = {}): Promise<void> {
  if (recordings.has(tabId))
    throw new ToolError('A trace is already running on this tab. Stop it first.');
  await hold(tabId, 'trace');
  const events: unknown[] = [];
  let finish!: () => void;
  const complete = new Promise<void>((resolve) => (finish = resolve));
  const stopListening = listen(tabId, (method, params) => {
    if (method === 'Tracing.dataCollected') events.push(...params.value);
    else if (method === 'Tracing.tracingComplete') finish();
  });
  recordings.set(tabId, { events, complete, stopListening });
  try {
    await send(tabId, 'Tracing.start', {
      categories: CATEGORIES.join(','),
      transferMode: 'ReportEvents',
    });
    if (options.reload) {
      const since = mark();
      await chrome.tabs.reload(tabId);
      await waitForNavigation(tabId, since, 'load', 30_000);
      // The largest paint is reported after the load event, once a frame was drawn.
      await sleep(PAINT_MS);
    }
  } catch (error) {
    recordings.delete(tabId);
    stopListening();
    release(tabId, 'trace');
    throw error;
  }
}

/**
 * Compress and encode text for the bridge.
 * @param text Text to send.
 * @returns Base64 of the gzipped text.
 */
async function gzipBase64(text: string): Promise<string> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = '';
  // In slices, because a call with millions of arguments overflows the stack.
  for (let i = 0; i < bytes.length; i += 32_768)
    binary += String.fromCharCode(...bytes.subarray(i, i + 32_768));
  return btoa(binary);
}

/**
 * Stop the trace, save it and summarize it.
 * @param tabId Target tab.
 * @param options `path` for the trace file; the default is the bridge's files folder.
 * @returns File path and a text summary.
 */
export async function stopTrace(
  tabId: number,
  options: { path?: string } = {},
): Promise<{ path: string; summary: string }> {
  const recording = recordings.get(tabId);
  if (!recording)
    throw new ToolError('No trace is running on this tab. Call page.trace.start() first.');
  recordings.delete(tabId);
  try {
    await send(tabId, 'Tracing.end');
    await recording.complete;
  } finally {
    recording.stopListening();
    release(tabId, 'trace');
  }
  const base64 = await gzipBase64(JSON.stringify({ traceEvents: recording.events }));
  const { path } = await askBridge('saveFile', { name: options.path ?? 'trace.json.gz', base64 });
  return { path, summary: await analyzeTrace(path) };
}

/**
 * Summarize a saved trace or explain one of its insights.
 * @param path Trace file.
 * @param insight Insight name from the summary.
 */
export async function analyzeTrace(path: string, insight?: string): Promise<string> {
  return (await askBridge('analyzeTrace', { path, insight }, 120_000)).text;
}
