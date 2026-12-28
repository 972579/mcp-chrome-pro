/**
 * Pages that scripts must never read or act on, whoever opened them: local files, which would give
 * access to the whole disk, and extension pages, where a script would have this extension's own
 * permissions and could get around every other limit.
 */
import { ToolError } from './errors';

/** Also matches wrapped addresses such as `view-source:file:` and `blob:chrome-extension:`. */
const PRIVATE_URL = /^(?:[a-z][a-z\d+.-]*:)*(?:file|chrome-extension):/i;

/**
 * Whether an address belongs to a page that scripts must not touch.
 * @param url Address as Chrome reports it; may be missing for a tab that is still opening.
 */
export function isPrivateUrl(url: string | undefined): boolean {
  return PRIVATE_URL.test(url ?? '');
}

/**
 * Refuse an address that scripts must not touch.
 * @param url Address of a tab, or one that is about to be opened.
 * @returns Nothing; throws a readable error for local files and extension pages.
 */
export function refusePrivateUrl(url: string | undefined): void {
  if (!isPrivateUrl(url)) return;
  throw new ToolError(
    'Local files (file://) and extension pages cannot be opened or read. To work on a local page, serve it over http://localhost.',
  );
}
