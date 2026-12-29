/**
 * Which MCP sessions are working on which tabs. Several clients can be connected at once, and one
 * must not be given a tab that another one is in the middle of using.
 */

/**
 * How long a tab counts as in use after a session last touched it. Long enough for a model to
 * decide on its next step. Short enough that a new conversation gets the tab of the previous one
 * back, because clients do not always say goodbye.
 */
export const IN_USE_MS = 120_000;

/** What one session does on one tab. */
interface Use {
  /** Scripts that are running on the tab now. */
  running: number;
  lastAt: number;
  /** When the last of the running scripts reaches its time limit. */
  endsBy: number;
}

/** Uses by tab, then by session. */
const uses = new Map<number, Map<string, Use>>();

/**
 * Record that a session works on a tab now.
 * @param session MCP session id.
 * @param tabId Tab id.
 * @returns The session's entry for the tab.
 */
function touch(session: string, tabId: number): Use {
  let sessions = uses.get(tabId);
  if (!sessions) uses.set(tabId, (sessions = new Map()));
  let use = sessions.get(session);
  if (!use) sessions.set(session, (use = { running: 0, lastAt: 0, endsBy: 0 }));
  use.lastAt = Date.now();
  return use;
}

/**
 * Record a single step of a session on a tab, such as a snapshot.
 * @param session MCP session id.
 * @param tabId Tab id.
 */
export function noteUse(session: string, tabId: number): void {
  touch(session, tabId);
}

/**
 * Mark a tab as in use for as long as a script runs, however long it is silent.
 * @param session MCP session id.
 * @param tabId Tab id.
 * @param endsBy When the script reaches its time limit, for those who wait for the tab.
 * @returns Function to call once when the script has ended; `IN_USE_MS` starts then.
 */
export function startUse(session: string, tabId: number, endsBy: number): () => void {
  const use = touch(session, tabId);
  use.running += 1;
  use.endsBy = Math.max(use.endsBy, endsBy);
  return () => {
    use.running -= 1;
    if (!use.running) use.endsBy = 0;
    use.lastAt = Date.now();
  };
}

/**
 * Explain why a script did not get a tab. Clients act on this text: they need to know whose script
 * is in the way, because waiting helps only with one that goes on.
 * @param session MCP session that wanted the tab.
 * @param tabId Tab id.
 * @param waitedMs How long it waited.
 * @returns Whose script uses the tab, when it ends at the latest, and what to do instead.
 */
export function busyMessage(session: string, tabId: number, waitedMs: number): string {
  const running = [...(uses.get(tabId) ?? [])].filter(([, use]) => use.running > 0);
  const other = running.find(([user]) => user !== session);
  const start = `Tab ${tabId} did not become free within ${waitedMs / 1000}s, so nothing was done there.`;
  const newTab = 'open a tab of your own with newTab: true';
  if (!other && running.length)
    return `${start} The script in the way is an earlier one of yours that has not stopped yet, not another client's. Try again once; if it is still there, reload the tab or ${newTab}.`;
  if (!other) return `${start} Other scripts were waiting for it, too. Try again, or ${newTab}.`;
  const seconds = Math.ceil((other[1].endsBy - Date.now()) / 1000);
  const end = seconds > 0 ? ` It ends within ${seconds}s at the latest.` : '';
  return `${start} Another client's script is using it.${end} Try again later, or ${newTab}.`;
}

/**
 * Who uses a tab at the moment.
 * @param session MCP session that asks.
 * @param tabId Tab id.
 * @returns `own`: this session does. `others`: at least one other session does.
 */
export function whoUses(session: string, tabId: number): { own: boolean; others: boolean } {
  const result = { own: false, others: false };
  for (const [user, { running, lastAt }] of uses.get(tabId) ?? []) {
    if (!running && Date.now() - lastAt >= IN_USE_MS) continue;
    if (user === session) result.own = true;
    else result.others = true;
  }
  return result;
}

/**
 * Whether a script works on a tab now, whoever's it is.
 * @param tabId Tab id.
 */
export function isRunning(tabId: number): boolean {
  return [...(uses.get(tabId)?.values() ?? [])].some(({ running }) => running > 0);
}

/**
 * Give up all tabs of a session that ended.
 * @param session MCP session id.
 */
export function endUses(session: string): void {
  for (const sessions of uses.values()) sessions.delete(session);
}

chrome.tabs.onRemoved.addListener((tabId) => uses.delete(tabId));
