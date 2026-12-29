/**
 * Recordings that go on between script runs: network requests, performance traces and GIFs. Each
 * belongs to the MCP session that started it. Only that session gets its content, and it ends with
 * the session, so nothing is recorded for a client that is gone or handed to another one.
 */
import { onUserCancel } from './debugger';
import { ToolError } from './errors';
import { whoUses } from './tab-use';

/** The script run that starts or ends a recording. */
export interface RecordingRun {
  /** MCP session the recording belongs to. */
  session: string;
  /** Aborted when the client disconnects, so that nothing starts after that. */
  signal: AbortSignal;
  /** Lines that the client gets with the result. */
  notes?: string[];
}

/** Said with what a recording has until the user ended the connection to its tab. */
const CUT_OFF =
  'Note: the recording ended when the user pressed "Cancel" on Chrome\'s debugging bar; what came later is missing.';

/** The recordings of one kind, at most one per tab. */
export class Recordings<T> {
  private static readonly kinds = new Set<Recordings<any>>();
  private readonly byTab = new Map<number, { session: string; recording: T; isCutOff?: boolean }>();

  /**
   * @param discard Stops a recording whose content nobody will ask for. Must not reject; for a
   *   closed tab there is nothing left to stop.
   */
  constructor(private readonly discard: (recording: T, tabId: number) => void | Promise<void>) {
    Recordings.kinds.add(this);
    chrome.tabs.onRemoved.addListener((tabId) => void this.drop(tabId));
    onUserCancel((tabId) => {
      const entry = this.byTab.get(tabId);
      if (entry) entry.isCutOff = true;
    });
  }

  /**
   * Whether the user ended the connection to a tab while it was recorded, so that something is
   * missing. The client is told so.
   * @param tabId Recorded tab.
   * @param run Current run, which gets a note then.
   */
  isCutOff(tabId: number, run: RecordingRun): boolean {
    const isCutOff = !!this.byTab.get(tabId)?.isCutOff;
    if (isCutOff) run.notes?.push(CUT_OFF);
    return isCutOff;
  }

  /**
   * Get a session's recording.
   * @param tabId Recorded tab.
   * @param session MCP session id.
   * @returns The recording, or undefined when there is none or another session started it.
   */
  get(tabId: number, session: string): T | undefined {
    const entry = this.byTab.get(tabId);
    return entry?.session === session ? entry.recording : undefined;
  }

  /**
   * Make room for a new recording: an earlier one of the tab is stopped and discarded. That of
   * another session is only touched when that session has not used the tab for a while, because
   * clients do not always say goodbye.
   * @param tabId Tab to record.
   * @param session MCP session that wants to record.
   * @returns Resolves when the tab is free; rejects while another session records it.
   */
  async claim(tabId: number, session: string): Promise<void> {
    const owner = this.byTab.get(tabId)?.session;
    if (owner !== undefined && owner !== session && whoUses(owner, tabId).own) {
      throw new ToolError(
        `Another client is recording tab ${tabId}. Use a tab of your own with newTab: true, or try again later.`,
      );
    }
    await this.drop(tabId);
  }

  /**
   * Keep a recording that has started.
   * @param tabId Recorded tab.
   * @param session MCP session it belongs to.
   * @param recording What `get` returns later.
   */
  set(tabId: number, session: string, recording: T): void {
    this.byTab.set(tabId, { session, recording });
  }

  /**
   * Forget a recording without stopping it, because the caller does that.
   * @param tabId Recorded tab.
   */
  delete(tabId: number): void {
    this.byTab.delete(tabId);
  }

  /**
   * Stop and forget a recording. Does nothing when the tab has none.
   * @param tabId Recorded tab.
   */
  private async drop(tabId: number): Promise<void> {
    const entry = this.byTab.get(tabId);
    this.byTab.delete(tabId);
    if (entry) await this.discard(entry.recording, tabId);
  }

  /**
   * Stop and discard recordings of every kind.
   * @param session MCP session that ended; without it, those of all sessions.
   */
  static end(session?: string): void {
    for (const kind of Recordings.kinds)
      for (const [tabId, entry] of [...kind.byTab])
        if (session === undefined || entry.session === session) void kind.drop(tabId);
  }
}
