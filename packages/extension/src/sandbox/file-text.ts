/** Turns what a script wants to save into text. */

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
    lines = [keys, ...rows.map((row) => keys.map((key) => row[key]))];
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
