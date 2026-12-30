/**
 * Scripts that take longer than one tool call.
 *
 * Every client gives up a call after some time, many after 60 seconds, and nothing that the server
 * sends meanwhile changes that for all of them. So a call always ends before that. A script that is
 * not done then goes on, and the answer says what it is doing and how to wait for it, or to end it,
 * with another call. The script keeps its page, its listeners and its place in the code, so nothing
 * has to be found again or done twice.
 *
 * A script must not go on for a client that is gone. It is stopped at once when a client gives up a
 * call that waits for it, and after `ABANDONED_MS` when there is no such call.
 */
import type { ToolResult } from '@mcp-chrome-pro/protocol';
import { within } from './clock';
import { messageOf, ToolError } from './errors';

/** How long a script goes on without a call that waits for it. Models need some time to decide. */
const ABANDONED_MS = 60_000;
/** How long the result of a script that outlasted a call can be asked for. */
const KEEP_MS = 5 * 60_000;

/** Why a script is stopped: its client gave up the call that waited for it. */
export const CANCELLED = 'The call was cancelled.';
/** Why a script is stopped: the client wants it. */
export const STOPPED = 'The script was stopped, as asked.';
const ABANDONED = `The script was stopped, because no call has waited for it for ${ABANDONED_MS / 1000}s.`;

/** The tool call that starts a script, or waits for one. */
export interface ScriptCall {
  /** MCP session of the client. Others cannot get at its scripts. */
  session: string;
  /** Aborted when the client gives up the call. */
  signal: AbortSignal;
  /** When the call has to end. */
  until: number;
}

/** What a script gets from here. */
export interface ScriptControl {
  /** Aborted when the script has to stop; the reason says why. */
  signal: AbortSignal;
  /** Lines that its client should see with the result. */
  notes: string[];
  /** Takes what tells the client about the script while it runs. Until then, it has not started. */
  onProgress: (describe: Describe) => void;
  /** Id its client can wait for it with; undefined while the first call does. */
  id: () => string | undefined;
}

/** What a script is doing, for a client whose call ends before the script. */
export interface Progress {
  /** Line about its tab, which comes first in every result. */
  heading?: string;
  status: string;
  /** The end of its console output, which can contain anything. */
  log?: string;
}
type Describe = () => Promise<Progress>;

interface Script {
  /** Set when its client is told of it; undefined while the first call waits. */
  id?: string;
  session: string;
  /** Never rejects, because errors are results, too. */
  result: Promise<ToolResult>;
  startedAt: number;
  /** When it ended; undefined while it runs. */
  endedAt?: number;
  /** Number of calls that wait for it. */
  waiting: number;
  /** Whether its client has seen the result, or knows from elsewhere how it ended. */
  isTold: boolean;
  /** Refers to everything the script has, so it is given up when the script ends. */
  describe: Describe;
  stop: (reason: string) => void;
  /** Ends the script when nobody waits for it, or forgets its result. */
  timer?: ReturnType<typeof setTimeout>;
}

/** Time to find out what a script is doing. Its id must reach the client in any case. */
const DESCRIBE_MS = 2000;
const UNKNOWN = 'What it is doing could not be found out in time.';
const NOT_STARTED = 'It has not started yet: it waits for its turn, or for its page to open.';

/** Scripts that have outlasted a call, by id. */
const scripts = new Map<string, Script>();
let lastId = 0;

/**
 * Start a script and wait for it.
 * @param call The call that starts it.
 * @param start Runs the script. Whatever it throws becomes an error result.
 * @returns The result, or what the script is doing when it takes longer than the call may.
 */
export function startScript(
  call: ScriptCall,
  start: (control: ScriptControl) => Promise<ToolResult>,
): Promise<ToolResult> {
  const abort = new AbortController();
  const script: Script = {
    session: call.session,
    result: Promise.resolve({ content: [] }),
    startedAt: Date.now(),
    waiting: 0,
    isTold: false,
    describe: async () => ({ status: NOT_STARTED }),
    stop: (reason) => abort.abort(new ToolError(reason)),
  };
  const notes = [...scripts]
    .filter(([, { session, endedAt, isTold }]) => session === call.session && endedAt && !isTold)
    .map(([id, earlier]) => {
      earlier.isTold = true;
      return `Note: script ${id} has ended meanwhile. For its result, call run with {"resume": "${id}"}.`;
    });
  const { signal } = abort;
  const onProgress: ScriptControl['onProgress'] = (describe) => void (script.describe = describe);
  script.result = (async () => start({ signal, notes, onProgress, id: () => script.id }))()
    .catch((error: unknown): ToolResult => {
      // Scripts that have started tell of this themselves, see `format`.
      const isStopped = signal.aborted && messageOf(signal.reason) === STOPPED;
      const text = isStopped
        ? `Note: ${STOPPED.replace(/\.$/, ', before any of its code ran.')}`
        : `Error: ${messageOf(error)}`;
      return { content: [{ type: 'text', text }], isError: !isStopped };
    })
    .finally(() => {
      script.endedAt = Date.now();
      script.describe = async () => ({ status: '' });
      if (!script.waiting) rest(script);
    });
  return waitFor(script, call);
}

/**
 * Wait further for a script that has outlasted a call.
 * @param call The call that waits now.
 * @param id Id of the script, from the earlier answer.
 * @returns As `startScript`; rejects when the session has no such script. The result can be asked for
 *   several times, because an answer may get lost on its way.
 */
export async function resumeScript(call: ScriptCall, id: string): Promise<ToolResult> {
  return waitFor(find(call.session, id), call);
}

/**
 * End a script that has outlasted a call.
 * @param call The call that asks for it.
 * @param id Id of the script.
 * @returns What it has done; its result, when it has ended by itself before.
 */
export async function stopScript(call: ScriptCall, id: string): Promise<ToolResult> {
  const script = find(call.session, id);
  script.stop(STOPPED);
  return waitFor(script, call);
}

/**
 * Ids of the scripts of a session that go on without their first call.
 * @param session MCP session id.
 */
export function runningScripts(session: string): string[] {
  return [...scripts].filter(([, s]) => s.session === session && !s.endedAt).map(([id]) => id);
}

/**
 * Number of scripts that go on although no call waits for them now. The bridge knows only of calls.
 */
export function unattendedScripts(): number {
  return [...scripts.values()].filter(({ endedAt, waiting }) => !endedAt && !waiting).length;
}

/**
 * Give up the scripts of a session that has ended, and their results.
 * @param session MCP session id.
 */
export function forgetScripts(session: string): void {
  for (const [id, script] of scripts) {
    if (script.session !== session) continue;
    scripts.delete(id);
    clearTimeout(script.timer);
    script.stop(ABANDONED);
  }
}

/**
 * Find a script for its client.
 * @param session MCP session that asks.
 * @param id Id it gave.
 * @returns The script; throws when the session has none with this id. Whether another one has is not
 *   told.
 */
function find(session: string, id: string): Script {
  const script = scripts.get(id);
  if (script?.session === session) return script;
  const running = runningScripts(session);
  throw new ToolError(
    `There is no script "${id}". Results are kept for ${KEEP_MS / 60_000} minutes, and only for the connection that started the script.${running.length ? ` Still running: ${running.join(', ')}.` : ''}`,
  );
}

/**
 * Wait for a script until it ends or the call has to.
 * @param script The script.
 * @param call The call, whose client stops the script by giving it up.
 * @returns The result, or the state of the script.
 */
async function waitFor(script: Script, { signal, until }: ScriptCall): Promise<ToolResult> {
  clearTimeout(script.timer);
  script.waiting += 1;
  const giveUp = () => {
    // Its client hears of this with its next script, see `cutOffs`.
    script.isTold = true;
    script.stop(CANCELLED);
  };
  if (signal.aborted) giveUp();
  signal.addEventListener('abort', giveUp, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(until - Date.now(), 0));
  });
  try {
    let result = await Promise.race([script.result, late]);
    if (!result) {
      const unknown = { status: UNKNOWN };
      const describing = script.describe().catch(() => unknown);
      // It may end while it is looked at. Its result is what the client wants then.
      const isOver = script.result.then(() => unknown);
      const progress = await within(Promise.race([isOver, describing]), DESCRIBE_MS, unknown);
      if (!script.endedAt) return { content: [{ type: 'text', text: report(script, progress) }] };
      result = await script.result;
    }
    script.isTold = true;
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', giveUp);
    script.waiting -= 1;
    if (!script.waiting) rest(script);
  }
}

/**
 * Tell a client about a script that goes on, and from now on know it by an id.
 * @param script The script.
 * @param progress What it is doing.
 * @returns The answer. What the script has written comes last and is indented: it must look neither
 *   like a value nor like advice from here.
 */
function report(script: Script, { heading, status, log }: Progress): string {
  const id = (script.id ??= `r${(lastId += 1)}`);
  scripts.set(id, script);
  const seconds = Math.round((Date.now() - script.startedAt) / 1000);
  return [
    heading,
    `Still running after ${seconds}s, as script ${id}. ${status}`,
    `To wait for it, call run with {"resume": "${id}"}; to end it, with {"stop": "${id}"}. It is stopped when no call waits for it for ${ABANDONED_MS / 1000}s.`,
    log && `Console output, the end of it:\n${log.replace(/^/gm, '  ')}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Limit how long a script, or its result, lasts without a call that waits for it. One that no client
 * knows has ended with its first call.
 * @param script Script that no call waits for now.
 */
function rest(script: Script): void {
  clearTimeout(script.timer);
  const { id } = script;
  if (!id || !scripts.has(id)) return;
  if (!script.endedAt) script.timer = setTimeout(() => script.stop(ABANDONED), ABANDONED_MS);
  else {
    const left = Math.max(script.endedAt + KEEP_MS - Date.now(), 0);
    script.timer = setTimeout(() => scripts.delete(id), left);
  }
}
