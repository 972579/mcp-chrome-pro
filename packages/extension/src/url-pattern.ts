/** Matching of addresses, shared by the background worker and the script sandbox. */

/** What a script looks for in an address: a part of it, a glob, or a regular expression. */
export interface UrlPattern {
  text?: string;
  regex?: string;
  flags?: string;
}

/** Marks `**` and `*` while the rest of a glob is escaped; neither can occur in an address. */
const ANY = '\0';
const SEGMENT = '\x01';

/**
 * Translate the parts of a glob. `*` stops at `/`, `**` does not, `{a,b}` means one of them.
 * @param glob Pattern.
 * @returns Source of a regular expression that is not anchored.
 */
function globSource(glob: string): string {
  return glob
    .replace(/\*\*+/g, ANY)
    .replace(/\*/g, SEGMENT)
    .replace(/[.+^$()|[\]\\?]/g, '\\$&')
    .replace(/\{([^{}]*)\}/g, (_all, list: string) => `(?:${list.split(',').join('|')})`)
    .replace(/[{}]/g, '\\$&')
    .replaceAll(ANY, '.*')
    .replaceAll(SEGMENT, '[^/]*');
}

/**
 * Build the address test of a pattern. Text without wildcards matches as a part of the address. A
 * glob for a whole address, starting with `**` or a scheme, must match up to the end, where a query
 * may follow; any other glob matches as a part, too.
 * @param pattern Pattern from the script; without one, every address matches.
 * @returns Test function.
 */
export function urlMatcher(pattern: UrlPattern = {}): (url: string) => boolean {
  if (pattern.regex !== undefined) {
    // A sticky or global expression would remember its position between addresses.
    const regex = new RegExp(pattern.regex, pattern.flags?.replace(/[gy]/g, ''));
    return (url) => regex.test(url);
  }
  const text = pattern.text ?? '';
  if (!text.includes('*')) return (url) => url.includes(text);
  const whole = /^(?:\*\*|[a-z][a-z\d+.-]*:)/i.test(text);
  const regex = new RegExp(whole ? `^${globSource(text)}(?:[?#].*)?$` : globSource(text));
  return (url) => regex.test(url);
}

/**
 * Convert a glob for the address of a page to a regular expression.
 * @param glob Pattern; without wildcards it must match the whole address, or its path when it
 *   starts with `/`.
 * @returns Anchored regular expression that ignores case.
 */
export function globToRegex(glob: string): RegExp {
  const body = globSource(glob);
  return glob.startsWith('/')
    ? new RegExp(`^[a-z][a-z\\d+.-]*://[^/]*${body}$`, 'i')
    : new RegExp(`^${body}/?$`, 'i');
}
