/**
 * Things a page does that a script listens to. They are sent to the script's worker, whose
 * listeners may have to answer: what to do with a dialog, or with an intercepted request.
 */
import { ToolError } from './errors';

/** Listeners of one script run. */
export class ScriptEvents {
  /** Questions the script has not answered yet. */
  private readonly questions = new Map<string, (answer: unknown) => void>();
  /** Readers for bodies of responses the script heard about, by response key. */
  readonly bodies = new Map<string, () => Promise<string>>();
  private closed = false;

  /**
   * @param post Delivers data to a listener in the script's worker.
   */
  constructor(private readonly post: (listener: string, data: unknown) => void) {}

  /**
   * Tell a listener that something happened. Does nothing after the script has ended.
   * @param listener Id the worker gave the listener.
   * @param data JSON-serializable description of the event.
   */
  emit(listener: string, data: unknown): void {
    if (!this.closed) this.post(listener, data);
  }

  /**
   * Tell a listener that something happened and wait for its decision.
   * @param listener Id the worker gave the listener.
   * @param data JSON-serializable description of the event.
   * @param question Id of the question; the worker sends it back with the answer.
   * @returns The answer; undefined when the listener did not decide or the script has ended.
   */
  ask<T>(listener: string, data: object, question: string): Promise<T | undefined> {
    if (this.closed) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      this.questions.set(question, resolve as (answer: unknown) => void);
      this.post(listener, { ...data, question });
    });
  }

  /**
   * Take the answer to a question. Further answers to the same question are ignored.
   * @param question Id of the question.
   * @param answer Decision of the listener, or undefined when it made none.
   */
  answer(question: string, answer: unknown): void {
    this.questions.get(question)?.(answer);
    this.questions.delete(question);
  }

  /**
   * Read the body of a response the script heard about.
   * @param key Key that came with the response.
   * @returns Body text; rejects when the browser no longer has it.
   */
  async body(key: string): Promise<string> {
    const read = this.bodies.get(key);
    if (!read) throw new ToolError('This response is from an earlier script; its body is gone.');
    return read();
  }

  /** End the run: nothing is delivered any more, and open questions count as undecided. */
  close(): void {
    this.closed = true;
    this.questions.forEach((resolve) => resolve(undefined));
    this.questions.clear();
    this.bodies.clear();
  }
}
