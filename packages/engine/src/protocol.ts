/** Messages between the extension worker and the engine running inside a page frame. */

/**
 * Reply of one engine call. `wait` means "not ready yet, call again"; the worker owns all timing.
 * When nothing matches, `idleMs` says for how long the document has not gained any elements.
 * `version` counts the changes of the document so far, see the operation `changed`. `refs` comes with
 * snapshots and is the number of the last ref that this document has given.
 */
export type EngineReply =
  | { s: 'ok'; v?: unknown; refs?: number }
  | { s: 'wait'; why: string; idleMs?: number; version?: number }
  | { s: 'error'; message: string }
  | { s: 'missing' };

/** Point in the frame's viewport, in CSS pixels. */
export interface Point {
  x: number;
  y: number;
}

export type ReadKind =
  | 'textContent'
  | 'innerText'
  | 'innerHTML'
  | 'outerHTML'
  | 'inputValue'
  | 'attribute'
  | 'box'
  | 'visible'
  | 'hidden'
  | 'enabled'
  | 'disabled'
  | 'editable'
  | 'checked'
  | 'count'
  | 'allTextContents'
  | 'allInnerTexts'
  | 'allBoxes';

/**
 * What became of watched input.
 * - `target`: the element received it.
 * - `nothing`: the page got no event at all.
 * - `released`: the element was pressed, but moved away before the release, so it got no click.
 * - `other`: another element was there. With `blocked` the page did not get to see the input, so
 *   it can be sent again; otherwise that element received it.
 */
export type Landing =
  { at: 'target' | 'nothing' | 'released' } | { at: 'other'; element: string; blocked: boolean };

/** Expected text of an assertion, in the form Playwright's matchers take. */
export interface ExpectedText {
  string?: string;
  regexSource?: string;
  regexFlags?: string;
  matchSubstring?: boolean;
  ignoreCase?: boolean;
  normalizeWhiteSpace?: boolean;
}

/** An assertion about elements, or about the document when the selector is `:root`. */
export interface Expectation {
  selector: string;
  /** Playwright's name of the assertion, e.g. `to.have.text`. */
  expression: string;
  isNot?: boolean;
  expressionArg?: string;
  expectedText?: ExpectedText[];
  expectedNumber?: number;
  expectedValue?: unknown;
  useInnerText?: boolean;
}

/** An element that a label is drawn next to, in the viewport of its frame. */
export interface LabelBox {
  ref: string;
  role: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Labels of one frame, and the iframes in it whose content is visible. */
export interface FrameLabels {
  boxes: LabelBox[];
  /** `x` and `y` are where the content of the iframe starts. */
  frames: { ref: string; x: number; y: number; width: number; height: number }[];
}

/** Size of an element and what decides about it. */
export interface LayoutInfo {
  /** Tag, id and classes. */
  element: string;
  /** Position in the viewport of the frame, and the widths of the edges around the content. */
  box: {
    x: number;
    y: number;
    width: number;
    height: number;
    margin: string;
    border: string;
    padding: string;
  };
  /** Sentences about display, position, and the flex or grid container. */
  layout: string[];
  /** Names and sizes of the elements around it, the nearest first, and of those directly in it. */
  parents: string[];
  children: string[];
  /** Why properties would do nothing here, by name, whether or not somebody sets them. */
  inactive: Record<string, string>;
}

/** Where something is, in the page it belongs to. */
export interface MeasuredBox {
  /** Tag, id and classes. */
  element: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Elements that a selector may have meant. */
export interface Suggestions {
  /** The part of the page they are in, when the selector led there. */
  inside?: string;
  /** Locators in JavaScript syntax. */
  locators: string[];
}

/** Something that looks wrong on a page. */
export interface LayoutProblem {
  problem:
    | 'overflow'
    | 'covered'
    | 'cut text'
    | 'distorted image'
    | 'sticks out'
    | 'squeezed'
    | 'overlapping texts'
    | 'uneven gaps'
    | 'not aligned';
  /** Tag, id and classes, as in a stylesheet. */
  element: string;
  /** Locator of the element in JavaScript syntax. */
  locator: string;
  detail: string;
}

/** Widths of a page and what looks wrong in its layout. */
export interface LayoutReport {
  /** Size of the window, and of all that can be scrolled to. */
  viewport: { width: number; height: number };
  page: { width: number; height: number };
  problems: LayoutProblem[];
  /** Number of problems that are not listed. */
  more: number;
}

/** An element at a point. */
export interface PointedElement {
  selector: string;
  preview: string;
  /** Where its document starts, when it is an iframe. */
  origin?: Point;
}

/** Values that some elements have with all the styles that are being tried out. */
export interface WantedStyle {
  /** Selector for the elements. */
  selector: string;
  /** Part of the elements, for example `::before`. */
  pseudo?: string;
  /** Selector as it was written. */
  label: string;
  /** Property as it was written, and its longhands. */
  property: string;
  names: string[];
  /** Values of the longhands for each of the first elements; none when the rule applies to nothing. */
  values: string[][];
}

/** What came of styles that are tried out. */
export interface PreviewResult {
  /** Whether the document had nothing to try out before, for example because it is a new one. */
  isFirst: boolean;
  /** Number of elements that the selectors match. */
  matched: number;
  /** One line for each declaration with a new value. */
  changed: string[];
  /** Elements that have another size or place now. */
  sizes: string[];
  /** Declarations that do nothing in this layout, with the reason. */
  inactive: string[];
  /**
   * Declarations that left an element as it was: it had the value already, or another rule is
   * stronger. `mark` is that element; the worker gets its number instead, see marks.ts.
   */
  same: { selector: string; property: string; pseudo?: string; mark: unknown }[];
  /** Rules that apply to nothing now, and when they do. */
  waiting: string[];
  /** Declarations that the browser did not understand. */
  invalid: string[];
  /** Something that the styles have made worse. */
  warning?: string;
  /** What the page looks like now, for `previewVerify`. */
  wanted: WantedStyle[];
}

/** A rule of all that is being tried out. */
export interface CollectedRule {
  /** Selectors and conditions, from the outside. */
  path: string[];
  declarations: { name: string; value: string; important: boolean }[];
  /** Another rule, such as `@keyframes`, as it was written. */
  raw?: string;
  /** Number of the element it is about, see marks.ts; undefined when there is none on the page. */
  mark?: number;
  pseudo?: string;
}

/** How far the page's own styles are from what was tried out. */
export interface VerifyResult {
  /** Number of declarations that were compared. */
  checked: number;
  /** What is different; `mark` is an element, of which the worker gets the number. */
  missing: { text: string; property: string; pseudo?: string; mark?: unknown }[];
  /** Declarations that applied to nothing when they were tried out. */
  unchecked: string[];
  /** Rules for more elements than were compared, with the numbers of both. */
  partly: string[];
  /**
   * Whether nothing is being tried out any more, because the page does the same by itself. Never
   * when nothing was compared.
   */
  ended: boolean;
}

export type ActionState = 'visible' | 'enabled' | 'editable' | 'stable';

/** The element of an operation that acts on it, as opposed to one that only reads. */
export interface ActedOn {
  selector: string;
  strict?: boolean;
  /**
   * Which script acts. It may use a ref again whose element is called something else since its own
   * last step; everyone else gets an error then. Without it nobody is known to have acted.
   */
  script?: string;
}

/** Arguments of every engine operation, by name. */
export interface EngineOps {
  /** Resolve an element, wait for its states, scroll to it and return where to click. */
  target: ActedOn & {
    states: ActionState[];
    position?: Point;
    force?: boolean;
    /**
     * Record which element receives the next mouse input, and keep it from any other element; read
     * the result with `landed`.
     */
    watch?: boolean;
  };
  /** Where the input after a watched `target` or `focus` went, as a `Landing`. */
  landed: Record<string, never>;
  /** Focus and select an editable element; `v` is `needsinput` when the worker must insert the text. */
  fill: ActedOn & { value: string; force?: boolean };
  /** Whether the last `fill` changed the element, so that lost input is noticed. */
  filled: { value: string };
  select: ActedOn & { options: Record<string, unknown>[] };
  read: { selector: string; kind: ReadKind; name?: string; strict?: boolean };
  waitFor: {
    selector: string;
    state: 'attached' | 'detached' | 'visible' | 'hidden';
    strict?: boolean;
  };
  /** Focus an element; with `watch`, record whether it receives the next key, see `landed`. */
  focus: ActedOn & { watch?: boolean };
  scroll: { selector: string; strict?: boolean };
  /** Click with synthetic DOM events; used only when the debugger is unavailable. */
  domClick: ActedOn & { button?: number; count?: number };
  /** Set a value with DOM events; used only when the debugger is unavailable. */
  domFill: ActedOn & { value: string };
  dispatchEvent: ActedOn & { type: string; init?: object };
  /** Select the text of an element, like a triple click. */
  selectText: { selector: string; strict?: boolean };
  /** Check an assertion; not ready until it holds. */
  expect: Expectation;
  /** An element as Markdown. */
  markdown: { selector: string; links?: boolean; strict?: boolean };
  /** The main content of the document as Markdown; the selector only names the frame. */
  content: { selector: string; links?: boolean };
  /** Take a snapshot and return where the controls in the viewport are. */
  labels: Record<string, never>;
  /**
   * Accessibility tree as text. Of long lists it has only the first items and `skippedText`. With
   * `search`, a regular expression, all lines that match are in it instead; `exact` looks at every
   * element for that, also at texts that only a stylesheet adds.
   */
  snapshot: { selector?: string; depth?: number; search?: string; exact?: boolean };
  /** Visible elements that resemble what a selector was looking for, as `Suggestions`. */
  suggest: { selector: string };
  /** Size and layout of an element, as `LayoutInfo`. With a token it is marked as well, see `mark`. */
  layout: { selector: string; token?: string; strict?: boolean };
  /** Try out CSS, see `PreviewResult`. The selector names the document. */
  preview: { selector: string; owner: string; id: string; css: string; token: string };
  /** End the steps of an owner, or one of them; `v` is `{ended: ids, wanted}`. */
  previewReset: { owner: string; id?: string };
  /** Put steps together; `v` is `{rules: CollectedRule[], present: ids of those on the page}`. */
  previewCollect: { owner: string; steps: { id: string; css: string }[]; token: string };
  /** Compare the page's own styles with what was tried out, see `VerifyResult`. */
  previewVerify: { owner: string; wanted: WantedStyle[]; token: string };
  /**
   * Look for problems in the layout, as `LayoutReport`. With `closely` it also looks for what is only
   * a problem where somebody is not content with a part of a page, such as gaps that differ.
   */
  problems: { selector: string; closely?: boolean; strict?: boolean };
  /** Boxes of all visible elements that match, at most `most`, as `MeasuredBox` in the viewport. */
  measure: { selector: string; most: number };
  /**
   * Bring animations to their end and hide the text cursor, or let them go on, so that two images of
   * the page can be compared.
   */
  still: { on: boolean };
  /**
   * Wait up to `waitMs` until the fonts and pictures of the page have loaded, without those that
   * load only when somebody scrolls to them; `v` is the number of pictures that are still missing.
   */
  loaded: { waitMs: number };
  /** Describe the element at a viewport point as a reusable selector, as `PointedElement`. */
  describe: Point;
  /**
   * Check that a selector is an iframe and return the token of the element, by which its document
   * can be told from others. The element gets `token` when it has none yet, and keeps it. With
   * `send` the document is told as well; it must have been asked for `frameToken` before.
   */
  frame: { selector: string; token: string; send?: boolean; strict?: boolean };
  /** The same for several elements; `v` has a token for each, or null when it is not an iframe. */
  frameTokens: { requests: { selector: string; token: string }[]; send?: boolean };
  /**
   * Token of the iframe element that shows this document. Without one of the `expected` tokens it
   * waits up to `waitMs` for the next one; `v` is null when there was none.
   */
  frameToken: { expected: string[]; waitMs?: number };
  /**
   * Wait up to `waitMs` until the document changes, or not at all when its number of changes is no
   * longer `since`. `v` is the number now.
   */
  changed: { since?: number; waitMs: number };
  /**
   * Return where the content of an iframe starts in this frame. Both points are inside the iframe:
   * `reveal` is scrolled to first when it is out of sight, and `scrolled` is set when that moved the
   * page; at `point` nothing may cover the iframe.
   */
  frameOrigin: { selector: string; reveal?: Point; point?: Point; strict?: boolean };
  /** Mark an element so the worker can find it through the debugger protocol. */
  mark: { selector: string; token: string; strict?: boolean };
  /** Remove marks that nobody has looked up. */
  unmark: { tokens: string[] };
  /** Mark every matching element; zero matches are fine. */
  markAll: { selector: string; token: string; strict?: boolean };
}

export type EngineOp = keyof EngineOps;

export interface EngineApi {
  /**
   * The reply comes as a promise only from operations that have to wait for the browser. `refs` is
   * the number of the last ref that any document in this frame has given.
   */
  call<K extends EngineOp>(
    op: K,
    arg: EngineOps[K],
    frameSeq: number,
    refs?: number,
  ): EngineReply | Promise<EngineReply>;
}

declare global {
  // eslint-disable-next-line no-var
  var __mcpEngine: EngineApi | undefined;
}
