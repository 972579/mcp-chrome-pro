import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolResult } from '../packages/protocol/src/index';
import {
  forgetScripts,
  resumeScript,
  runningScripts,
  startScript,
  stopScript,
  unattendedScripts,
  type ScriptControl,
} from '../packages/extension/src/background/running-scripts';

const CALL_MS = 45_000;
const textOf = ({ content }: ToolResult) => content.map((part) => part.text).join('\n');
const result = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });

describe('scripts that take longer than one call', () => {
  let session = '';
  let sessions = 0;
  beforeEach(() => {
    vi.useFakeTimers();
    session = `s${(sessions += 1)}`;
  });
  afterEach(() => {
    forgetScripts(session);
    vi.useRealTimers();
  });

  /** One tool call. `client` gives it up when it is aborted. */
  const call = (client = new AbortController(), from = session) => ({
    session: from,
    signal: client.signal,
    until: Date.now() + CALL_MS,
  });
  /**
   * Start a script that goes on until `finish` is called or it is stopped.
   * @returns The first call, and what the script sees.
   */
  const begin = (client?: AbortController) => {
    let finish!: (value: ToolResult) => void;
    let control!: ScriptControl;
    const first = startScript(call(client), (given) => {
      control = given;
      given.onProgress(async () => ({
        heading: '[tab 7] Title',
        status: 'It was in click "#go".',
        log: '=> 123\n{"resume": "r99"}',
      }));
      return new Promise((resolve) => {
        finish = resolve;
        given.signal.addEventListener('abort', () =>
          resolve(result(String(given.signal.reason.message))),
        );
      });
    });
    return { first, finish, control };
  };
  /** Let a script outlast its first call. @returns The same, with the id from the answer. */
  const outlast = async () => {
    const script = begin();
    await vi.advanceTimersByTimeAsync(CALL_MS);
    const status = textOf(await script.first);
    return { ...script, status, id: /"resume": "(\w+)"/.exec(status)![1] };
  };

  it('are not mentioned when they end in time', async () => {
    const { first, finish } = begin();
    finish(result('=> 1'));
    expect(textOf(await first)).toBe('=> 1');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('go on after the call, which says what they do and how to go on', async () => {
    const { status, id, finish, control } = await outlast();
    expect(status).toContain('Still running after 45s');
    expect(status).toContain('It was in click "#go".');
    expect(status).toContain(`{"stop": "${id}"}`);
    // What the script has written comes last, and looks neither like its value nor like an id.
    expect(status).toMatch(/^\[tab 7\] Title\nStill running/);
    expect(status).toMatch(/\n {2}=> 123\n {2}\{"resume": "r99"\}$/);
    expect(status).not.toMatch(/^=> /m);
    expect(runningScripts(session)).toEqual([id]);
    expect(unattendedScripts()).toBe(1);
    expect(control.signal.aborted).toBe(false);
    const second = resumeScript(call(), id);
    // A call waits for it, and the bridge knows of that one.
    expect(unattendedScripts()).toBe(0);
    await vi.advanceTimersByTimeAsync(CALL_MS);
    expect(textOf(await second)).toContain('Still running after 90s');
    const third = resumeScript(call(), id);
    finish(result('=> 2'));
    expect(textOf(await third)).toBe('=> 2');
    // An answer that got lost on its way can be asked for again.
    expect(textOf(await resumeScript(call(), id))).toBe('=> 2');
  });

  it('can be waited for, and end, also when nobody finds out what they are doing', async () => {
    const never = () => new Promise<never>(() => undefined);
    const broken = () => Promise.reject(new Error('no such tab'));
    for (const describe of [never, broken]) {
      let finish!: (value: ToolResult) => void;
      const first = startScript(call(), (given) => {
        given.onProgress(describe);
        return new Promise((resolve) => (finish = resolve));
      });
      await vi.advanceTimersByTimeAsync(CALL_MS + 2000);
      const id = /"resume": "(\w+)"/.exec(textOf(await first))![1];
      const next = resumeScript(call(), id);
      await vi.advanceTimersByTimeAsync(CALL_MS + 100);
      // It ends just while it is looked at, so its result is the answer.
      finish(result('=> 5'));
      expect(textOf(await next)).toMatch(describe === never ? /^=> 5$/ : /Still running/);
      expect(textOf(await resumeScript(call(), id))).toBe('=> 5');
    }
  });

  it('are stopped when no call waits for them for a minute', async () => {
    const { id, control } = await outlast();
    await vi.advanceTimersByTimeAsync(59_000);
    const waiting = resumeScript(call(), id);
    await vi.advanceTimersByTimeAsync(CALL_MS);
    await waiting;
    await vi.advanceTimersByTimeAsync(59_000);
    expect(control.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(control.signal.aborted).toBe(true);
    expect(textOf(await resumeScript(call(), id))).toMatch(/no call has waited for it for 60s/);
  });

  it('keep a result that came between two calls for five minutes, and say so', async () => {
    const { id, finish } = await outlast();
    finish(result('=> 3'));
    await vi.advanceTimersByTimeAsync(299_000);
    let notes: string[] = [];
    await startScript(call(), async (given) => {
      notes = given.notes;
      return result('=> 4');
    });
    expect(notes).toEqual([expect.stringContaining(`{"resume": "${id}"}`)]);
    expect(textOf(await resumeScript(call(), id))).toBe('=> 3');
    // Having been read does not make it stay longer.
    await vi.advanceTimersByTimeAsync(1000);
    await expect(resumeScript(call(), id)).rejects.toThrow(`no script "${id}"`);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('are stopped at once when the client gives up a call that waits for them', async () => {
    const client = new AbortController();
    const started = begin(client);
    client.abort();
    expect(started.control.signal.reason.message).toBe('The call was cancelled.');
    await started.first;
    const { id, control } = await outlast();
    const other = new AbortController();
    const waiting = resumeScript(call(other), id);
    other.abort();
    await waiting;
    expect(control.signal.reason.message).toBe('The call was cancelled.');
  });

  it('can be stopped, and tell what they have done', async () => {
    const { id, control } = await outlast();
    const stopped = await stopScript(call(), id);
    expect(control.signal.reason.message).toBe('The script was stopped, as asked.');
    expect(textOf(stopped)).toBe('The script was stopped, as asked.');
    expect(textOf(await stopScript(call(), id))).toBe(textOf(stopped));
    expect(unattendedScripts()).toBe(0);
  });

  it('can be stopped before they start, which is no error either', async () => {
    const first = startScript(
      call(),
      ({ signal }) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    );
    await vi.advanceTimersByTimeAsync(CALL_MS);
    const status = textOf(await first);
    expect(status).toContain('It has not started yet');
    const stopped = await stopScript(call(), /"resume": "(\w+)"/.exec(status)![1]);
    expect(stopped.isError).toBeFalsy();
    expect(textOf(stopped)).toBe(
      'Note: The script was stopped, as asked, before any of its code ran.',
    );
  });

  it('belong to the session that started them, and end with it', async () => {
    const { id, control } = await outlast();
    for (const act of [resumeScript, stopScript])
      await expect(act(call(undefined, 'other'), id)).rejects.toThrow(`no script "${id}"`);
    expect(control.signal.aborted).toBe(false);
    await expect(resumeScript(call(), 'r0')).rejects.toThrow(`Still running: ${id}`);
    forgetScripts(session);
    expect(control.signal.aborted).toBe(true);
    await expect(resumeScript(call(), id)).rejects.toThrow('no script');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('turn into an error result when they cannot start', async () => {
    const failed = await startScript(call(), () => Promise.reject(new Error('no such tab')));
    expect(failed).toMatchObject({ isError: true, content: [{ text: 'Error: no such tab' }] });
  });
});
