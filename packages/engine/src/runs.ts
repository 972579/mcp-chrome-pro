/** How snapshots shorten long lists; shared by the engine and the extension's worker. */

/** A run of similar siblings longer than this is shortened to its first items. */
export const MAX_RUN = 40;
export const RUN_SAMPLE = 15;

/**
 * Text that the engine puts in place of items it did not look at.
 * @param count Number of items.
 */
export const skippedText = (count: number) => `⟦${count} more⟧`;

/** Finds such a text; the group is the number. */
export const SKIPPED_TEXT = /⟦(\d+) more⟧/;
