/** Turns what a script wants to save into the content of a file. */

/** Chrome refuses larger messages to the bridge; base64 adds a third. */
const MAX_FILE_BYTES = 40 * 1024 * 1024;

/**
 * Write one field of a CSV file.
 * @param value Any value; objects become JSON, missing values stay empty.
 */
function csvField(value: unknown): string {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Write rows as CSV.
 * @param rows Lists of values, or objects, whose keys become the first line. Anything else is a row
 *   with a single value.
 */
function csv(rows: unknown[]): string {
  const isRecord = (row: unknown): row is Record<string, unknown> =>
    typeof row === 'object' && row !== null && !Array.isArray(row);
  let lines: unknown[][];
  if (rows.length && rows.every(isRecord)) {
    const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    // Not what objects have by themselves: a column can be named `constructor`.
    const field = (row: object, key: string) =>
      Object.hasOwn(row, key) ? (row as Record<string, unknown>)[key] : undefined;
    lines = [keys, ...rows.map((row) => keys.map((key) => field(row, key)))];
  } else lines = rows.map((row) => (Array.isArray(row) ? row : [row]));
  return lines.map((line) => `${line.map(csvField).join(',')}\n`).join('');
}

/**
 * Turn a value into the content of a file.
 * @param name File name; its ending decides about the format of rows.
 * @param data Text, which stays as it is, or anything that JSON can hold.
 * @returns The text; throws when there is nothing to write.
 */
export function fileText(name: string, data: unknown): string {
  if (typeof data === 'string') return data;
  if (Array.isArray(data) && /\.csv$/i.test(name)) return csv(data);
  const text = JSON.stringify(data);
  if (text === undefined)
    throw new Error('page.save got nothing to write. Give it a text, or data for JSON or CSV.');
  return text;
}

/**
 * Encode text for the way to the bridge. This is done here because Chrome writes messages as JSON,
 * in which quotes and line breaks take twice the space and would make a large file too large.
 * @param text Content of the file.
 * @returns The text as UTF-8 in base64; throws when it is too long for one file.
 */
export function encodeFile(text: string): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_FILE_BYTES)
    throw new Error(
      `page.save: ${Math.round(bytes.length / 1024 / 1024)} MB are too much for one file, the limit is 40 MB. Use several.`,
    );
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
