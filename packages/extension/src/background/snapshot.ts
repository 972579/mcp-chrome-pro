/** Accessibility snapshots across frames, with filtering and size limits. */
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
/** A run of similar siblings longer than this is shortened to its first items. */
const MAX_RUN = 40;
const RUN_SAMPLE = 15;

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
 * Shorten long runs of similar siblings, such as thousands of tree items, so that the rest of
 * the page fits into the result. Items that are selected, checked or focused are kept.
 * @param nodes Sibling nodes.
 */
function collapseRuns(nodes: SnapshotNode[]): SnapshotNode[] {
  const result: SnapshotNode[] = [];
  for (let start = 0; start < nodes.length;) {
    const role = roleOf(nodes[start]);
    let end = start + 1;
    while (end < nodes.length && roleOf(nodes[end]) === role) end += 1;
    const run = nodes.slice(start, end);
    if (run.length <= MAX_RUN) result.push(...run);
    else {
      const rest = run.slice(RUN_SAMPLE);
      const marked = rest.filter((node) => /\[(selected|checked|active)\b/.test(node.line));
      result.push(...run.slice(0, RUN_SAMPLE), ...marked.slice(0, RUN_SAMPLE));
      const hidden = rest.length - Math.min(marked.length, RUN_SAMPLE);
      result.push({
        line: `- … ${hidden} more ${role} items; use search to find one`,
        children: [],
      });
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
 */
async function expandFrames(
  tabId: number,
  frame: FramePlace,
  text: string,
  depth: number,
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
      const reply = await callEngine(tabId, child.frameId, 'snapshot', {}).catch(() => undefined);
      if (reply?.s !== 'ok' || !reply.v) return line;
      const nested = await expandFrames(tabId, child, reply.v as string, depth + 1);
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
 * @returns Snapshot text, and whether it is all there is rather than an excerpt.
 */
export async function takeSnapshot(
  ctx: OperationContext,
  options: SnapshotOptions = {},
): Promise<{ text: string; complete: boolean }> {
  // The first one is that of the page. Pages built from parts may have more in their shadow DOM.
  const selector = options.selector ?? 'body >> nth=0';
  const { value, target } = await runEngine<string, 'snapshot'>(
    ctx,
    'snapshot',
    { selector },
    'snapshot',
  );
  const frame = { frameId: target.frameId, path: target.path };
  let text = await waiting(ctx, 'the iframes to answer', expandFrames(ctx.tabId, frame, value, 0));
  text = compactSnapshot(text, options.search);
  if (options.search && !text)
    return { text: `Nothing on the page matches /${options.search}/i.`, complete: false };
  const limited = limitSnapshot(text, options.maxChars ?? DEFAULT_MAX_CHARS);
  return {
    text: limited || '(the page is empty)',
    complete: limited === text && !options.search,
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
