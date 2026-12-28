/** Performance trace analysis with the engine behind DevTools' Performance panel. */
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { BridgeRequests } from '@mcp-chrome-pro/protocol';

/** The few parts of the trace engine's results used here; its own types are not stable. */
interface Insight {
  insightKey: string;
  title: unknown;
  description: unknown;
  state: 'pass' | 'fail' | 'informative';
  metricSavings?: Record<string, number>;
  wastedBytes?: number;
}

interface TraceEvent {
  name: string;
  ph: string;
  ts: number;
  dur?: number;
  pid?: number;
  tid?: number;
  cat?: string;
  s?: string;
  args?: {
    frame?: string;
    data?: {
      url?: string;
      frame?: string;
      isOutermostMainFrame?: boolean;
      documentLoaderURL?: string;
      [key: string]: unknown;
    };
  };
}

const LONG_TASK_US = 50_000;
/** Detail fields that repeat the headline or point into the raw trace. */
const SKIPPED_FIELDS = new Set([
  'strings',
  'title',
  'description',
  'docs',
  'insightKey',
  'state',
  'relatedEvents',
  'category',
  'frameId',
  'createOverlays',
]);

/**
 * Text of a localized string, which is either plain or an id with values.
 * @param value String or message object.
 */
function plain(value: unknown): string {
  const text = typeof value === 'string' ? value : ((value as { i18nId?: string })?.i18nId ?? '');
  return text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}

/**
 * Reduce an insight's details to readable data: event objects become address and duration.
 * @param value Any value from an insight.
 * @param depth Nesting level.
 */
function condense(value: unknown, depth = 0): unknown {
  if (typeof value === 'number') return Math.round(value * 100) / 100;
  if (value === null || typeof value !== 'object')
    return typeof value === 'string' ? value.slice(0, 300) : value;
  if (depth > 4) return undefined;
  if (value instanceof Map) return condense([...value.entries()], depth);
  if (value instanceof Set) return condense([...value], depth);
  if (Array.isArray(value)) return value.slice(0, 10).map((item) => condense(item, depth + 1));
  const event = value as TraceEvent;
  if (typeof event.name === 'string' && 'ts' in event) {
    return {
      event: event.name,
      url: event.args?.data?.url?.slice(0, 200),
      ms: event.dur && Math.round(event.dur / 1000),
    };
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !SKIPPED_FIELDS.has(key))
      .map(([key, item]) => [key, condense(item, depth + 1)]),
  );
}

/**
 * Main-thread work that blocks input: long tasks, and the scripts that ran longest.
 * @param events Raw trace events.
 */
function describeWork(events: TraceEvent[]): string[] {
  const long = events
    .filter((e) => e.ph === 'X' && e.name === 'RunTask' && (e.dur ?? 0) >= LONG_TASK_US)
    .map((e) => e.dur! / 1000);
  const scripts = new Map<string, number>();
  for (const { name, dur, args } of events) {
    const url = args?.data?.url;
    if (dur && url && (name === 'EvaluateScript' || name === 'FunctionCall'))
      scripts.set(url, (scripts.get(url) ?? 0) + dur / 1000);
  }
  const top = [...scripts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .filter(([, ms]) => ms >= 1);
  return [
    `Long tasks: ${long.length}${long.length ? `, longest ${Math.round(Math.max(...long))} ms, total ${Math.round(long.reduce((a, b) => a + b, 0))} ms` : ''}`,
    ...top.map(([url, ms]) => `  script ${Math.round(ms)} ms  ${url.slice(0, 200)}`),
  ];
}

/**
 * Add the browser-process events the analysis needs. Traces recorded through an extension contain
 * only the page's own process, which says the same things in CommitLoad events.
 * @param events Raw trace events; navigation events are completed in place.
 * @returns Events with the missing ones in front; unchanged for complete traces.
 */
export function restoreBrowserEvents(events: TraceEvent[]): TraceEvent[] {
  if (events.some((event) => event.name === 'TracingStartedInBrowser')) return events;
  const commits = events
    .filter((event) => event.name === 'CommitLoad' && event.args?.data?.isOutermostMainFrame)
    .sort((a, b) => a.ts - b.ts);
  if (!commits.length) return events;
  for (const event of events) {
    const data = event.args?.data;
    if (event.name !== 'navigationStart' || !data || data.documentLoaderURL) continue;
    const commit = commits.find(
      (c) => c.args!.data!.frame === event.args!.frame && c.ts >= event.ts,
    );
    if (commit) data.documentLoaderURL = commit.args!.data!.url;
  }
  const start = events.reduce(
    (min, event) => (event.ts > 0 && event.ts < min ? event.ts : min),
    Infinity,
  );
  const frame = ({ pid, args }: TraceEvent) => ({
    frame: args!.data!.frame,
    url: args!.data!.url,
    name: '',
    processId: pid,
    isOutermostMainFrame: true,
    isInPrimaryMainFrame: true,
  });
  const browserEvent = (name: string, ts: number, data: object) =>
    ({
      name,
      ts,
      ph: 'I',
      s: 't',
      pid: 0,
      tid: 0,
      cat: 'disabled-by-default-devtools.timeline',
      args: { data },
    }) as TraceEvent;
  return [
    browserEvent('TracingStartedInBrowser', start, {
      frameTreeNodeId: 1,
      persistentIds: true,
      frames: [frame(commits[0])],
    }),
    ...commits.map((commit) => browserEvent('FrameCommittedInBrowser', commit.ts, frame(commit))),
    ...events,
  ];
}

/**
 * Summarize a trace, or explain one insight of it.
 * @param params Trace file (JSON, optionally gzipped) and an optional insight name.
 * @returns Text for the model.
 */
export async function analyzeTrace({
  path,
  insight,
}: BridgeRequests['analyzeTrace']['params']): Promise<{ text: string }> {
  const raw = await fs.readFile(path);
  const text = (raw[0] === 0x1f && raw[1] === 0x8b ? await promisify(gunzip)(raw) : raw).toString(
    'utf8',
  );
  let events: TraceEvent[];
  try {
    const json = JSON.parse(text);
    events = json.traceEvents ?? json;
    if (!Array.isArray(events)) throw new Error();
  } catch {
    throw new Error(`Not a performance trace: ${path}`);
  }

  const { polyfillDOMRect } = await import('@paulirish/trace_engine/analyze-trace.mjs');
  polyfillDOMRect();
  const Trace = await import('@paulirish/trace_engine/models/trace/trace.js');
  const model = Trace.TraceModel.Model.createWithAllHandlers();
  await model.parse(restoreBrowserEvents(events) as never);
  const parsed = model.parsedTrace();
  const lines: string[] = [];
  const names = new Set<string>();
  const sets = [...(parsed?.insights?.values() ?? [])];
  // The part before the first navigation has its own, mostly empty, set.
  const navigations = sets.filter((set) => set.navigation);
  for (const set of navigations.length ? navigations : sets) {
    const insights = Object.entries(set.model as unknown as Record<string, Insight>);
    insights.forEach(([name]) => names.add(name));
    if (insight) {
      const found = insights.find(([name]) => name.toLowerCase() === insight.toLowerCase())?.[1];
      if (found)
        lines.push(
          `${plain(found.title)} (${found.state}) — ${set.url.href}`,
          plain(found.description),
          JSON.stringify(condense(found)),
        );
      continue;
    }
    const lcp = Trace.Insights.Common.getLCP(set);
    const cls = Trace.Insights.Common.getCLS(set);
    const inp = Trace.Insights.Common.getINP(set);
    lines.push(
      `Page ${set.url.href}`,
      `LCP ${lcp ? `${Math.round(lcp.value / 1000)} ms` : 'not measured'}, CLS ${cls.value.toFixed(3)}, INP ${inp ? `${Math.round(inp.value / 1000)} ms` : 'not measured'}`,
      ...insights
        .filter(([, item]) => item.state === 'fail')
        .map(([name, item]) => {
          const savings = Object.entries(item.metricSavings ?? {})
            .filter(([, ms]) => ms > 0)
            .map(([metric, ms]) => `${metric} -${Math.round(ms)} ms`);
          if (item.wastedBytes && item.wastedBytes >= 1024)
            savings.push(`${Math.round(item.wastedBytes / 1024)} KB`);
          return `  ${name}: ${plain(item.title)}${savings.length ? ` (${savings.join(', ')})` : ''}`;
        }),
    );
  }
  if (insight && !lines.length)
    throw new Error(`No insight "${insight}". Available: ${[...names].join(', ')}`);
  if (!insight)
    lines.push(
      ...describeWork(events),
      'page.trace.analyze(path, "InsightName") explains one of the insights.',
    );
  return { text: lines.join('\n') };
}
