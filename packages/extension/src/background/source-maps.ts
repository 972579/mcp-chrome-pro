/**
 * Where compiled styles were written. Compilers of Sass, Less, PostCSS and all others describe that
 * in source maps, which have the same form everywhere.
 */
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { within } from './clock';

/** Largest map that is read, in bytes. */
const MAX_BYTES = 10_000_000;
/**
 * Longest time to wait for a map. The place in the compiled file is good enough when it takes longer,
 * and the map is there for the next question.
 */
const LOAD_MS = 800;
/** How long a map is kept. One of a changed stylesheet has another key. */
const KEEP_MS = 300_000;
const MAX_KEPT = 12;

/** The part of a stylesheet's header that leads to its map. */
export interface MappedSheet {
  sourceMapURL?: string;
  sourceURL: string;
  frameId?: string;
  length?: number;
}

/** Sends a command to the process of the page. */
type Ask = <T = any>(method: string, params?: object) => Promise<T>;

/** Maps by address and length of the stylesheet; undefined for those that cannot be read. */
const kept = new Map<string, { at: number; map: Promise<TraceMap | undefined> }>();

/** Decode the content of a `data:` address. */
function dataOf(url: string): string {
  const comma = url.indexOf(',');
  const content = url.slice(comma + 1);
  if (!/;base64$/i.test(url.slice(0, comma))) return decodeURIComponent(content);
  return new TextDecoder().decode(Uint8Array.from(atob(content), (char) => char.charCodeAt(0)));
}

/**
 * Read a file the way the page itself would, with its network access and nothing more.
 * @param ask Sends commands.
 * @param frameId Protocol id of the frame that has the stylesheet.
 * @param url Address of the file.
 * @returns Its text; undefined when it is not there or too large.
 */
async function fileOf(ask: Ask, frameId: string, url: string): Promise<string | undefined> {
  const options = { disableCache: false, includeCredentials: true };
  const { resource } = await ask('Network.loadNetworkResource', { frameId, url, options });
  if (!resource.success || !resource.stream) return undefined;
  const { stream: handle } = resource;
  const chunks: Uint8Array[] = [];
  try {
    for (let size = 0; ;) {
      const { data, base64Encoded, eof } = await ask('IO.read', { handle });
      const bytes = base64Encoded
        ? Uint8Array.from(atob(data), (char) => char.charCodeAt(0))
        : new TextEncoder().encode(data);
      chunks.push(bytes);
      size += bytes.length;
      if (size > MAX_BYTES) return undefined;
      if (eof) return await new Blob(chunks as BlobPart[]).text();
    }
  } finally {
    await ask('IO.close', { handle }).catch(() => undefined);
  }
}

/** Read the map of a stylesheet. Never rejects. */
async function load(ask: Ask, sheet: MappedSheet, address: URL): Promise<TraceMap | undefined> {
  try {
    const text =
      address.protocol === 'data:'
        ? dataOf(address.href)
        : sheet.frameId && (await fileOf(ask, sheet.frameId, address.href));
    if (!text) return undefined;
    // Some servers put a line before the map that keeps other pages from reading it as a script.
    const json = JSON.parse(text.replace(/^\)\]\}'[^\n]*\n/, ''));
    return new TraceMap(json, address.protocol === 'data:' ? sheet.sourceURL : address.href);
  } catch {
    return undefined;
  }
}

/**
 * Name a source file the way it is called in the project.
 * @param source Address from a map.
 * @param origin Origin of the page; files of its own site are shown without it.
 */
export function sourceName(source: string, origin: string): string {
  const name = source.replace(/^webpack:\/\/[^/]*\//, '').replace(/^\.\//, '');
  if (name !== source) return name.replace(/\?[\w-]*$/, '');
  if (source.startsWith('file://')) return decodeURIComponent(source.slice(7));
  return source.startsWith(`${origin}/`) ? source.slice(origin.length) : source;
}

/**
 * Find the place in the source that a place in a stylesheet comes from.
 * @param ask Sends commands to the process that has the stylesheet.
 * @param sheet The stylesheet.
 * @param line Line in it, counted from 0.
 * @param column Column in it, counted from 0.
 * @param origin Origin of the page.
 * @returns File and line, for example `src/card.scss:12`; undefined when there is no map, when it is
 *   on another site, or when it says nothing about the place.
 */
export async function originalPlace(
  ask: Ask,
  sheet: MappedSheet,
  line: number,
  column: number,
  origin: string,
): Promise<string | undefined> {
  if (!sheet.sourceMapURL) return undefined;
  const base = /^https?:/.test(sheet.sourceURL) ? sheet.sourceURL : origin;
  if (!URL.canParse(sheet.sourceMapURL, base)) return undefined;
  const address = new URL(sheet.sourceMapURL, base);
  // The page decides about the address, and must not send anybody to other computers with it.
  if (address.protocol !== 'data:' && address.origin !== new URL(base).origin) return undefined;
  const key = `${address.href.slice(0, 2000)} ${address.href.length} ${sheet.length}`;
  const now = Date.now();
  for (const [name, { at }] of kept)
    if (now - at > KEEP_MS || kept.size > MAX_KEPT) kept.delete(name);
  let entry = kept.get(key);
  if (!entry) kept.set(key, (entry = { at: now, map: load(ask, sheet, address) }));
  const map = await within(entry.map, LOAD_MS, undefined);
  if (!map) return undefined;
  const found = originalPositionFor(map, { line: line + 1, column });
  return found.source === null ? undefined : `${sourceName(found.source, origin)}:${found.line}`;
}
