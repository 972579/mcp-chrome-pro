/** Snapshots as differences to the previous one, so a page that hardly changed costs little. */

/** What a session was shown last on a tab. */
interface Shown {
  url: string;
  /** Options the snapshot was taken with; others make it incomparable. */
  options: string;
  text: string;
  /** Size limit that it was cut to; Infinity when all of it was shown. */
  seen: number;
  at: number;
}

/** Last snapshots by session and tab. */
const shown = new Map<string, Shown>();
/** After this time the client may have dropped the earlier snapshot from its context. */
export const FORGET_MS = 10 * 60_000;
/** Larger comparisons take too long; pages that differ this much are better shown in full. */
const MAX_CELLS = 4_000_000;
/** A difference longer than this share of the snapshot is not worth reading. */
const WORTH_IT = 0.6;

/** One line of a comparison. */
interface Change {
  mark: ' ' | '+' | '-';
  line: string;
}

/**
 * Compare two texts line by line.
 * @param before Earlier lines.
 * @param after Later lines.
 * @returns All lines with their marks, or undefined when the texts are too long to compare.
 */
function compareLines(before: string[], after: string[]): Change[] | undefined {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start])
    start += 1;
  let end = 0;
  const most = Math.min(before.length, after.length) - start;
  while (end < most && before.at(-1 - end) === after.at(-1 - end)) end += 1;
  const old = before.slice(start, before.length - end);
  const now = after.slice(start, after.length - end);
  if (old.length * now.length > MAX_CELLS) return undefined;
  const width = now.length + 1;
  // lengths[i * width + j]: longest common part of old from i and now from j.
  const lengths = new Uint32Array((old.length + 1) * width);
  for (let i = old.length - 1; i >= 0; i -= 1)
    for (let j = now.length - 1; j >= 0; j -= 1)
      lengths[i * width + j] =
        old[i] === now[j]
          ? lengths[(i + 1) * width + j + 1] + 1
          : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
  const middle: Change[] = [];
  for (let i = 0, j = 0; i < old.length || j < now.length;) {
    if (i < old.length && j < now.length && old[i] === now[j]) {
      middle.push({ mark: ' ', line: old[i] });
      i += 1;
      j += 1;
    } else if (
      j >= now.length ||
      (i < old.length && lengths[(i + 1) * width + j] >= lengths[i * width + j + 1])
    ) {
      middle.push({ mark: '-', line: old[i] });
      i += 1;
    } else {
      middle.push({ mark: '+', line: now[j] });
      j += 1;
    }
  }
  const same = (line: string): Change => ({ mark: ' ', line });
  return [
    ...after.slice(0, start).map(same),
    ...middle,
    ...after.slice(after.length - end).map(same),
  ];
}

/**
 * Show what changed between two snapshots: the lines that were added or removed, below the elements
 * that contain them.
 * @param before Earlier snapshot.
 * @param after Later snapshot.
 * @returns Lines starting with `+`, `-` or a space; empty when nothing changed; undefined when the
 *   later snapshot is the better answer.
 */
export function diffSnapshots(before: string, after: string): string | undefined {
  if (before === after) return '';
  const changes = compareLines(before.split('\n'), after.split('\n'));
  if (!changes) return undefined;
  const result: string[] = [];
  /** Elements that contain the current line, outermost first. */
  const parents: { indent: number; line: string; written: boolean }[] = [];
  for (const { mark, line } of changes) {
    const indent = line.length - line.trimStart().length;
    while (parents.length && parents.at(-1)!.indent >= indent) parents.pop();
    if (mark !== ' ') {
      for (const parent of parents) {
        if (!parent.written) result.push(`  ${parent.line}`);
        parent.written = true;
      }
      result.push(`${mark} ${line}`);
    }
    parents.push({ indent, line, written: mark !== ' ' });
  }
  const text = result.join('\n');
  return text.length <= after.length * WORTH_IT ? text : undefined;
}

/**
 * Shorten a snapshot to what changed since the session's last one of the same page, and remember it
 * for the next time. Pages that are too long to be shown as a whole are compared as a whole, too.
 * @param session MCP session id.
 * @param tab Tab id and address.
 * @param options Options of the snapshot, as text.
 * @param snapshot `text` as it would be shown, `whole`, all of it, and `limit`, the size that was
 *   asked for. How long `text` is depends on where a line ends and on what is explained in it, so it
 *   does not tell whether more is wanted than before. Without `whole` it is the result of a search,
 *   which is neither compared nor remembered.
 * @param full Whether the client wants the snapshot itself in any case. It is remembered all the same.
 * @returns The difference with an explanation, or the snapshot itself.
 */
export function shortenRepeated(
  session: string,
  tab: { id: number; url: string },
  options: string,
  { text, whole, limit }: { text: string; whole?: string; limit: number },
  full = false,
): string {
  if (whole === undefined) return text;
  const key = `${session} ${tab.id}`;
  const last = shown.get(key);
  const seen = text === whole ? Infinity : limit;
  const entry = { url: tab.url, options, text: whole, seen, at: Date.now() };
  shown.set(key, entry);
  if (!last || last.url !== tab.url || last.options !== options) return text;
  if (Date.now() - last.at > FORGET_MS) return text;
  if (full) {
    // Without a change, what was shown before still counts. A change may be in what is cut off now.
    if (last.text === whole) entry.seen = Math.max(seen, last.seen);
    return text;
  }
  // Whoever asks for more than before wants to see what was cut off.
  if (seen > last.seen) return text;
  const difference = diffSnapshots(last.text, whole);
  // Of a long page more may have changed than is shown of it.
  if (difference === undefined || difference.length > text.length * WORTH_IT) return text;
  // Only together with the difference is what was shown before still worth something.
  entry.seen = last.seen;
  const seconds = Math.round((Date.now() - last.at) / 1000);
  const rest = 'full: true shows everything';
  const cut =
    last.seen === Infinity
      ? ''
      : ' The page is longer than what is shown; use search for the rest.';
  return difference
    ? `Only what changed since your snapshot ${seconds}s ago (+ added, - removed); other refs stay valid, ${rest}.${cut}\n${difference}`
    : `Nothing changed since your snapshot ${seconds}s ago; its refs stay valid, ${rest}.${cut}`;
}

/**
 * Forget what a session was shown, because it ended.
 * @param session MCP session id.
 */
export function forgetShown(session: string): void {
  for (const key of shown.keys()) if (key.startsWith(`${session} `)) shown.delete(key);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const key of shown.keys()) if (key.endsWith(` ${tabId}`)) shown.delete(key);
});
