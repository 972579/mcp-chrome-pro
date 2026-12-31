/**
 * The end of MCP sessions. Everything the extension keeps for a session is given up here, so that
 * nothing goes on in the browser for a client that is gone.
 */
import { forgetHints } from './hints';
import { Recordings } from './recordings';
import { forgetScripts } from './running-scripts';
import { closeSandbox } from './script-runner';
import { endPreviews } from './styles';
import { forgetShown } from './snapshot-diff';
import { forgetSession } from './tabs';
import { forgetMarks } from './visual';

/** Sessions that have called a tool and have not ended. */
const sessions = new Set<string>();

/**
 * Remember a session, so that it can be ended when the bridge is lost.
 * @param session MCP session id.
 */
export function noteSession(session: string): void {
  sessions.add(session);
}

/**
 * Give up everything a session has: its script and those that wait, `state`, recordings, styles that
 * it is trying out, and its tabs, which stay open and are free for other clients at once.
 * @param session MCP session id.
 * @returns Resolves when its worker was told to end.
 */
export async function endSession(session: string): Promise<void> {
  sessions.delete(session);
  forgetSession(session);
  forgetShown(session);
  // Stops the session's script first, so it cannot start another recording afterwards.
  const closed = closeSandbox(session);
  forgetScripts(session);
  forgetHints(session);
  Recordings.end(session);
  endPreviews(session);
  forgetMarks(session);
  await closed;
}

/**
 * End all sessions, because the bridge is gone. Their clients cannot get an answer any more, and
 * the next bridge knows nothing of them.
 * @returns Resolves when all workers were told to end.
 */
export async function endAllSessions(): Promise<void> {
  await Promise.all([...sessions].map(endSession));
}
