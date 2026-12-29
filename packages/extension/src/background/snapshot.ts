/** Accessibility snapshots across frames, with filtering and size limits. */
import type { EngineOps } from '@mcp-chrome-pro/engine';
import { MAX_RUN, RUN_SAMPLE, SKIPPED_TEXT } from '@mcp-chrome-pro/engine/runs';
import {
  callEngine,
  framesOfRefs,
  parseRef,
  runEngine,
  type FramePlace,
  type OperationContext,
} from './engine-client';
import { ToolError } from './errors';
import { waiting } from './steps';

const DEFAULT_MAX_CHARS = 20_000;
const MAX_FRAME_DEPTH = 4;

export interface SnapshotOptions {
  selector?: string;
  search?: string;
  maxChars?: number;
}

/** One line of a snapshot with the lines nested below it. */
interface SnapshotNode {
  line: string;
  children: SnapshotNode[];
}

/** Longest line shown; tables of logs or JSON would otherwise fill the whole result. */
const MAX_LINE_CHARS = 400;

/**
 * Parse snapshot text into a tree; nesting is two spaces per level.
 * @param text Snapshot text.
 */
function parseSnapshot(text: string): SnapshotNode[] {
  const root: SnapshotNode = { line: '', children: [] };
  const stack: { indent: number; node: SnapshotNode }[] = [{ indent: -1, node: root }];
  for (const raw of text.split('\n')) {
    const line = raw.trimStart();
    if (!line) continue;
    const indent = raw.length - line.length;
    while (stack.at(-1)!.indent >= indent) stack.pop();
    const node = { line, children: [] };
    stack.at(-1)!.node.children.push(node);
    stack.push({ indent, node });
  }
  return root.children;
}

/**
 * Remove what carries no information: icon font characters, empty elements, and plain wrappers
 * around a single element. Clickable, named and stateful elements stay.
 * @param nodes Sibling nodes.
 * @returns Simplified siblings.
 */
function simplify(nodes: SnapshotNode[]): SnapshotNode[] {
  return nodes.flatMap((node) => {
    // Private use characters are icon glyphs; they mean nothing outside their font.
    const line = node.line.replace(/[\uE000-\uF8FF]/g, '').replace(/:\s+$/, ':');
    const children = simplify(node.children);
    const bare = line.replace(/:$/, '');
    if (bare === '- text' && !children.length) return [];
    if (/^- generic( \[ref=\w+\])?$/.test(bare)) {
      if (!children.length) return [];
      if (children.length === 1) return children;
    }
    return [{ line: children.length ? `${bare}:` : bare === line ? line : bare, children }];
  });
}

/**
 * Role of a snapshot line, used to recognize lists of similar items.
 * @param node Snapshot node.
 */
const roleOf = (node: SnapshotNode) => /^- '?"?([\w/]+)/.exec(node.line)?.[1] ?? '';

/**
 * Say that items of a list are not shown.
 * @param count Number of items.
 * @param role Their role; empty when it is not known.
 */
const moreItems = (count: number, role: string) =>
  `… ${count} more ${role ? `${role} ` : ''}items; use search to find one`;

/**
 * Shorten long runs of similar siblings, such as thousands of tree items, so that the rest of
 * the page fits into the result. Items that are selected, checked or focused are kept. The engine
 * has done the same already where the siblings are elements of one kind; what it left out is
 * described here.
 * @param nodes Sibling nodes.
 */
function collapseRuns(nodes: SnapshotNode[]): SnapshotNode[] {
  const result: SnapshotNode[] = [];
  for (let start = 0; start < nodes.length;) {
    const skipped = SKIPPED_TEXT.exec(nodes[start].line);
    if (skipped) {
      const before = result.at(-1);
      const more = moreItems(Number(skipped[1]), before ? roleOf(before) : '');
      const alone = /^- text: "?⟦[^⟧]*⟧"?$/.test(nodes[start].line);
      const line = alone ? `- ${more}` : nodes[start].line.replace(SKIPPED_TEXT, more);
      result.push({ ...nodes[start], line });
      start += 1;
      continue;
    }
    const role = roleOf(nodes[start]);
    let end = start + 1;
    while (end < nodes.length && roleOf(nodes[end]) === role && !SKIPPED_TEXT.test(nodes[end].line))
      end += 1;
    const run = nodes.slice(start, end);
    if (run.length <= MAX_RUN) result.push(...run);
    else {
      const rest = run.slice(RUN_SAMPLE);
      const marked = rest.filter((node) => /\[(selected|checked|active)\b/.test(node.line));
      result.push(...run.slice(0, RUN_SAMPLE), ...marked.slice(0, RUN_SAMPLE));
      const hidden = rest.length - Math.min(marked.length, RUN_SAMPLE);
      result.push({ line: `- ${moreItems(hidden, role)}`, children: [] });
    }
    start = end;
  }
  return result.map(({ line, children }) => ({ line, children: collapseRuns(children) }));
}

/**
 * Turn a search text into a regular expression.
 * @param pattern Regular expression source, or a plain string when it is not valid as one.
 */
function toRegex(pattern: string): RegExp {
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }
}

/**
 * Keep the nodes that match and their ancestors.
 * @param nodes Sibling nodes.
 * @param regex What to look for.
 */
function filterNodes(nodes: SnapshotNode[], regex: RegExp): SnapshotNode[] {
  return nodes.flatMap(({ line, children }) => {
    const kept = filterNodes(children, regex);
    return kept.length || regex.test(line) ? [{ line, children: kept }] : [];
  });
}

/**
 * Shorten one line. With a search, the part around the match stays visible.
 * @param line Snapshot line.
 * @param regex Current search.
 */
function shorten(line: string, regex?: RegExp): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  const cut = line.length - MAX_LINE_CHARS;
  const at = regex?.exec(line)?.index ?? 0;
  if (at < MAX_LINE_CHARS - 50) return `${line.slice(0, MAX_LINE_CHARS)}… (+${cut} characters)`;
  return `${line.slice(0, 100)} … ${line.slice(at - 50, at + MAX_LINE_CHARS - 150)}… (+${cut} characters)`;
}

/**
 * Make raw snapshot text compact and, with a search, keep only matching lines with their parents.
 * @param text Snapshot text from the engine, iframes included.
 * @param search Regular expression or plain text.
 * @returns Compact snapshot; empty when nothing matches.
 */
export function compactSnapshot(text: string, search?: string): string {
  const regex = search ? toRegex(search) : undefined;
  const simple = simplify(parseSnapshot(text));
  const nodes = regex ? filterNodes(simple, regex) : collapseRuns(simple);
  const render = (list: SnapshotNode[], depth: number): string[] =>
    list.flatMap(({ line, children }) => [
      '  '.repeat(depth) + shorten(line, regex),
      ...render(children, depth + 1),
    ]);
  return render(nodes, 0).join('\n');
}

/**
 * Cut text at a line boundary and say how to get the rest.
 * @param text Text to limit.
 * @param maxChars Maximum length.
 * @param hint What to do to see more.
 */
export function limitText(text: string, maxChars: number, hint: string): string {
  if (text.length <= maxChars) return text;
  const end = text.lastIndexOf('\n', maxChars);
  const kept = text.slice(0, end > 0 ? end : maxChars);
  return `${kept}\n… ${text.length - kept.length} more characters. ${hint}`;
}

/**
 * Cut a snapshot that is too long.
 * @param text Snapshot text.
 * @param maxChars Maximum length.
 */
export function limitSnapshot(text: string, maxChars: number): string {
  return limitText(text, maxChars, 'Narrow it with search or selector, or raise maxChars.');
}

/**
 * Snapshot one frame and splice the snapshots of its iframes under their elements.
 * @param tabId Tab id.
 * @param frame Frame to read and how it is reached.
 * @param text The frame's own snapshot.
 * @param depth Nesting level, to stop runaway pages.
 * @param options What to look for in the iframes.
 */
async function expandFrames(
  tabId: number,
  frame: FramePlace,
  text: string,
  depth: number,
  options: EngineOps['snapshot'],
): Promise<string> {
  if (depth >= MAX_FRAME_DEPTH || !/^\s*- iframe\b/m.test(text)) return text;
  const matches = text
    .split('\n')
    .map((line) => ({ line, match: /^(\s*)- iframe\b.*\[ref=((?:f\d+)?e\d+)\]/.exec(line) }));
  const refs = matches.flatMap(({ match }) => (match ? [match[2]] : []));
  const children = await framesOfRefs(tabId, frame, refs).catch(() => undefined);
  const lines = await Promise.all(
    matches.map(async ({ line, match }) => {
      const child = match && children?.get(match[2]);
      if (!child) return line;
      const asking = callEngine(tabId, child.frameId, 'snapshot', options);
      const reply = await asking.catch(() => undefined);
      if (reply?.s !== 'ok' || !reply.v) return line;
      const nested = await expandFrames(tabId, child, reply.v as string, depth + 1, options);
      const indented = nested
        .split('\n')
        .map((l) => `${match[1]}  ${l}`)
        .join('\n');
      return `${line.replace(/:$/, '')}:\n${indented}`;
    }),
  );
  return lines.join('\n');
}

/**
 * Read a page, or part of it, as an accessibility tree with refs.
 * @param ctx Tab, timeout and abort signal.
 * @param options Root selector, line filter and size limit.
 * @returns Snapshot text, and the same before it was cut. Without `whole` it is the result of a
 *   search, which cannot be compared with other snapshots.
 */
export async function takeSnapshot(
  ctx: OperationContext,
  options: SnapshotOptions = {},
): Promise<{ text: string; whole?: string }> {
  // The first one is that of the page. Pages built from parts may have more in their shadow DOM.
  const selector = options.selector ?? 'body >> nth=0';
  const read = async (what: EngineOps['snapshot']): Promise<string> => {
    const arg = { ...what, selector };
    const { value, target } = await runEngine<string, 'snapshot'>(ctx, 'snapshot', arg, 'snapshot');
    const frame = { frameId: target.frameId, path: target.path };
    const expanding = expandFrames(ctx.tabId, frame, value, 0, what);
    return compactSnapshot(await waiting(ctx, 'the iframes to answer', expanding), options.search);
  };
  const { search } = options;
  let text = await read({ search });
  // The engine left out what it was sure not to match. Before saying that there is nothing, look
  // at everything.
  if (search && !text) text = await read({ search, exact: true });
  if (options.search && !text) return { text: `Nothing on the page matches /${options.search}/i.` };
  const limited = limitSnapshot(text, options.maxChars ?? DEFAULT_MAX_CHARS);
  return {
    text: limited || '(the page is empty)',
    whole: options.search ? undefined : text,
  };
}

/**
 * Validate a ref early, for a clear error.
 * @param selector Selector from a tool call.
 */
export function assertSelector(selector: unknown): asserts selector is string {
  if (typeof selector !== 'string' || !(parseRef(selector) || selector.trim())) {
    throw new ToolError('selector must be a non-empty string');
  }
}
