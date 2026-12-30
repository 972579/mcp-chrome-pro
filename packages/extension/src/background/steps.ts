/**
 * What a script is busy with, so that the error about its time limit can name the step that used up
 * the time. Kept in memory only and for one script at a time; nothing is said unless time runs out,
 * or the user asked for timings in the settings.
 */

/** Longest selector shown. */
const MAX_SELECTOR_CHARS = 120;

/**
 * Methods whose first argument is a selector. Only that may be shown. Others start with a text, an
 * address, a key or code, which can contain a password or a token.
 */
const SELECTOR_FIRST = new Set([
  'click',
  'fill',
  'press',
  'type',
  'setChecked',
  'selectOption',
  'hover',
  'focus',
  'scroll',
  'drag',
  'dispatchEvent',
  'selectText',
  'read',
  'waitFor',
  'evaluateOn',
  'evaluateInFrame',
  'setInputFiles',
  'inspect',
]);

/** Methods that change something, so that doing them again may do harm. */
const ACTING = new Set([
  'goto',
  'reload',
  'goBack',
  'goForward',
  'click',
  'fill',
  'press',
  'type',
  'setChecked',
  'selectOption',
  'drag',
  'dispatchEvent',
  'pressKey',
  'insertText',
  'setInputFiles',
  'request',
]);
/** Input without a target. It changes something, but naming it would tell nobody what was done. */
const RAW_INPUT = new Set(['mouse', 'keyDown', 'keyUp']);
/** Most finished steps that are named. */
const MAX_NAMED_STEPS = 6;

/** Names that scripts know, where the method behind them is called something else. */
const PUBLIC_NAMES: Record<string, string> = {
  type: 'pressSequentially',
  setChecked: 'check',
  scroll: 'scrollIntoViewIfNeeded',
  drag: 'dragTo',
  evaluateOn: 'evaluate',
  evaluateInFrame: 'evaluate',
  pressKey: 'keyboard.press',
  insertText: 'keyboard.insertText',
  'response.wait': 'waitForResponse',
  'download.expect': 'waitForDownload',
  'download.wait': 'waitForDownload',
  'popup.wait': 'waitForPopup',
};

/**
 * Name a page call without giving away what the script enters or sends.
 * @param method Name in `pageMethods`.
 * @param args Arguments from the script.
 * @returns The name that scripts use, with the selector if there is one, e.g. `fill "#user"`.
 */
export function nameCall(method: string, args: unknown[]): string {
  let name = PUBLIC_NAMES[method] ?? method;
  // The second argument is one of a few fixed words, such as `count` or `textContent`.
  if (method === 'read') name = String(args[1]);
  if (method === 'type' && !args[0]) name = 'keyboard.type';
  // `waitForFunction` and `expect` pause between two looks, everyone else asks for a fixed time.
  if (method === 'sleep') name = args[1] ? 'waitForTimeout' : 'a repeated check';
  const target = method === 'expect' ? (args[0] as { selector?: unknown })?.selector : args[0];
  if (typeof target !== 'string' || !(method === 'expect' || SELECTOR_FIRST.has(method)))
    return name;
  const selector = target.replace(/\s+/g, ' ');
  const cut = selector.length > MAX_SELECTOR_CHARS;
  return `${name} "${cut ? `${selector.slice(0, MAX_SELECTOR_CHARS)}…` : selector}"`;
}

/** Something that began at some time and has not ended. */
interface Pending {
  what: string;
  since: number;
}

/**
 * The one that began first.
 * @param pending What has not ended, in the order it began.
 */
const oldest = <T extends Pending>(pending: Set<T>): T | undefined => pending.values().next().value;

/**
 * Seconds with one decimal.
 * @param ms Milliseconds.
 */
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

/** Waits shorter than this are left out of the timings; they explain nothing. */
const MIN_TIMING_MS = 1;

/**
 * Where the time of one tool call went. Things that go on at the same time under the same name count
 * once, so that a name never has more time than the whole call.
 */
export class Timings {
  private readonly startedAt = performance.now();
  private readonly spans = new Map<string, { total: number; open: number; since: number }>();

  /**
   * Count the time until some work ends.
   * @param what What the call waits for meanwhile; must not contain anything a script entered.
   * @param work The work.
   * @returns The result of `work`, whose errors are passed on.
   */
  async measure<T>(what: string, work: Promise<T>): Promise<T> {
    let span = this.spans.get(what);
    if (!span) this.spans.set(what, (span = { total: 0, open: 0, since: 0 }));
    if (!span.open) span.since = performance.now();
    span.open += 1;
    try {
      return await work;
    } finally {
      span.open -= 1;
      if (!span.open) span.total += performance.now() - span.since;
    }
  }

  /**
   * Summarize the call up to now.
   * @returns One line with the whole time and what it went into, longest first. Different things can
   *   go on at the same time, so the parts may add up to more than the whole.
   */
  describe(): string {
    const now = performance.now();
    const parts = [...this.spans]
      .map(([what, { total, open, since }]) => ({ what, ms: total + (open ? now - since : 0) }))
      .filter(({ ms }) => ms >= MIN_TIMING_MS)
      .sort((a, b) => b.ms - a.ms)
      .map(({ what, ms }) => `${what} ${Math.round(ms)}`);
    const whole = `Timing: ${Math.round(now - this.startedAt)} ms`;
    return parts.length ? `${whole}; waited for ${parts.join(', ')}` : whole;
  }
}

/** One page call of a script. */
export class Step implements Pending {
  readonly since = Date.now();
  /** What the call waits for inside, in the order it began. */
  readonly waits = new Set<Pending>();
  /** How the call ended; undefined while it goes on. */
  outcome?: 'done' | 'failed';
  /** Resolves when the call has ended, however it did. */
  readonly ended: Promise<void>;
  private resolveEnded!: () => void;

  /**
   * @param what Name of the call, see `nameCall`.
   * @param timings Where to add up the waits of the whole tool call.
   * @param acts Whether the call changes something.
   */
  constructor(
    readonly what: string,
    private readonly timings?: Timings,
    readonly acts = false,
  ) {
    this.ended = new Promise((resolve) => (this.resolveEnded = resolve));
  }

  /**
   * Note that the call has ended.
   * @param succeeded Whether it did what it should.
   */
  end(succeeded: boolean): void {
    this.outcome = succeeded ? 'done' : 'failed';
    this.resolveEnded();
  }

  /**
   * Note what the call waits for while some work goes on.
   * @param what Completes "waiting for …"; must not contain anything the script entered.
   * @param work The work.
   * @returns The result of `work`, whose errors are passed on.
   */
  async wait<T>(what: string, work: Promise<T>): Promise<T> {
    const entry = { what, since: Date.now() };
    this.waits.add(entry);
    try {
      return await (this.timings ? this.timings.measure(what, work) : work);
    } finally {
      this.waits.delete(entry);
    }
  }
}

/** The page calls of one script that have not ended. Every run has its own, so none are mixed up. */
export class Steps {
  private readonly open = new Set<Step>();
  /** Steps that changed something and succeeded, in order. */
  private readonly finished: string[] = [];

  /** @param timings Where to add up what the calls wait for. */
  constructor(private readonly timings?: Timings) {}

  /**
   * Note that a page call begins. The caller must report its end.
   * @param method Name in `pageMethods`.
   * @param args Arguments from the script.
   */
  begin(method: string, args: unknown[]): Step {
    const acts = ACTING.has(method) || RAW_INPUT.has(method);
    const step = new Step(nameCall(method, args), this.timings, acts);
    this.open.add(step);
    return step;
  }

  /**
   * Note that a page call has ended.
   * @param step The call.
   * @param succeeded Whether it did what it should.
   */
  end(step: Step, succeeded = false): void {
    this.open.delete(step);
    step.end(succeeded);
    if (succeeded && step.acts && !RAW_INPUT.has(step.what)) this.finished.push(step.what);
  }

  /** The calls that change something and have not ended, in the order they began. */
  acting(): Step[] {
    return [...this.open].filter(({ acts }) => acts);
  }

  /**
   * Tell what a script did before it failed. Whoever corrects it must not do that again unseen.
   * @param intro Beginning of the line.
   * @returns One line; undefined when it changed nothing.
   */
  describeFinished(
    intro = 'Done before the error, so do not simply repeat it',
  ): string | undefined {
    const { length } = this.finished;
    if (!length) return undefined;
    const named = this.finished.slice(-MAX_NAMED_STEPS).join(', ');
    const count = length > MAX_NAMED_STEPS ? `${length} steps, the last ones: ` : '';
    return `${intro}: ${count}${named}`;
  }

  /** Forget everything, because the script has ended. Calls that are stuck would stay for ever. */
  clear(): void {
    this.open.clear();
  }

  /**
   * Describe the call that has been going on for the longest time.
   * @returns For example `click "#go", which had run for 7.9s and was waiting for the page to answer
   *   (7.8s)`; undefined when the script is not in a page call, for example in a loop of its own.
   */
  describe(): string | undefined {
    const step = oldest(this.open);
    if (!step) return undefined;
    const now = Date.now();
    const wait = oldest(step.waits);
    const inside = wait ? ` and was waiting for ${wait.what} (${seconds(now - wait.since)})` : '';
    return `${step.what}, which had run for ${seconds(now - step.since)}${inside}`;
  }
}

/**
 * Note what an operation waits for, if it belongs to a page call of a script. Snapshots and
 * screenshots that a client asks for directly do not.
 * @param ctx Context of the operation.
 * @param what Completes "waiting for …"; must not contain anything the script entered.
 * @param work The work.
 * @returns The result of `work`, whose errors are passed on.
 */
export function waiting<T>(ctx: { step?: Step }, what: string, work: Promise<T>): Promise<T> {
  return ctx.step ? ctx.step.wait(what, work) : work;
}
