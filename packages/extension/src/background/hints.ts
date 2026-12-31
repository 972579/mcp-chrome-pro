/**
 * Remembers what the client of a session was told. It still has the earlier results, so a note that
 * comes with every one of them costs much and says nothing new.
 */

/** When each session was told something last, by session and then by what it was. */
const told = new Map<string, Map<string, number>>();

/**
 * Whether the client of a session does not know something yet. This does not count it as told, see
 * `noteTold`.
 * @param session MCP session id.
 * @param topic What it is about.
 * @param againMs After this time it is new again, because the client may have dropped the earlier
 *   result from its context. Without it, a session is told only once.
 * @returns True when it was not told, or that is too long ago.
 */
export function isNews(session: string, topic: string, againMs = Infinity): boolean {
  return Date.now() - (told.get(session)?.get(topic) ?? -Infinity) >= againMs;
}

/**
 * Remember what a result tells the client. Only what it says in words counts, and not what it sums up,
 * as in "and 2 more".
 * @param session MCP session id. It must not have ended, or this is never forgotten.
 * @param topics What the client knows now.
 */
export function noteTold(session: string, topics: string[]): void {
  let known = told.get(session);
  if (!known) told.set(session, (known = new Map()));
  for (const topic of topics) known.set(topic, Date.now());
}

/**
 * Forget what a session was told, because it ended.
 * @param session MCP session id.
 */
export function forgetHints(session: string): void {
  told.delete(session);
}
