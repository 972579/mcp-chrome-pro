/** Fits what a script produced into a result that a model can read. */

/** Longest text of a result. */
export const MAX_OUTPUT_CHARS = 30_000;
/** What console output gets of that at least, when the returned value is long as well. */
const LOG_SHARE_CHARS = 4000;
/** Longest error; it can quote large parts of a page. */
const MAX_ERROR_CHARS = 8000;

/** How to get at data that is too long for a result. */
const SAVE_HINT =
  "return less, or write it to a file: await page.save('data.json', value) returns its path";

/** Parts of a result, in the order in which they are shown. */
export interface ScriptOutput {
  /**
   * The tab and what the reader has to know. Never cut, and short. Notes do not contain `=> `, by
   * which programs that call the tool find the value.
   */
  head: string[];
  /** Console output of the script. */
  logs: string[];
  error?: string;
  /** Returned value as text. It may have been cut already; `outputLength` is its real length. */
  output?: string;
  outputLength?: number;
}

/**
 * Cut the middle out of a text, because the beginning says what it is and the end what happened last.
 * @param text Text.
 * @param limit Longest result, not counting the note about what is missing.
 */
function cutMiddle(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const start = Math.floor(limit / 3);
  const end = text.length - (limit - start);
  return `${text.slice(0, start)}\n… ${end - start} characters of console output left out …\n${text.slice(end)}`;
}

/**
 * Put a result together. When it is too long, console output is cut first and the returned value
 * after that; the error and the notes stay.
 * @param parts What the script produced.
 * @returns At most about `MAX_OUTPUT_CHARS` characters.
 */
export function fitOutput({ head, logs, error, output, outputLength }: ScriptOutput): string {
  const fixed = [...head];
  const failure = error === undefined ? [] : [`Error: ${error.slice(0, MAX_ERROR_CHARS)}`];
  const used = [...fixed, ...failure].join('\n').length;
  const log = logs.join('\n');
  const room = Math.max(MAX_OUTPUT_CHARS - used, 0);
  const forOutput = Math.max(room - Math.min(log.length, LOG_SHARE_CHARS), 0);
  const value: string[] = [];
  if (output !== undefined) {
    const shown = output.slice(0, forOutput);
    const missing = (outputLength ?? output.length) - shown.length;
    value.push(`=> ${shown}`);
    if (missing > 0) value.push(`… ${missing} more characters; ${SAVE_HINT}`);
  }
  const forLogs = Math.max(room - value.join('\n').length, LOG_SHARE_CHARS);
  return [...fixed, ...(logs.length ? [cutMiddle(log, forLogs)] : []), ...failure, ...value].join(
    '\n',
  );
}
