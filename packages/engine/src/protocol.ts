/** Messages between the extension worker and the engine running inside a page frame. */

/**
 * Reply of one engine call. `wait` means "not ready yet, call again"; the worker owns all timing.
 * When nothing matches, `idleMs` says for how long the document has not gained any elements.
 */
export type EngineReply =
  | { s: 'ok'; v?: unknown }
  | { s: 'wait'; why: string; idleMs?: number }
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
  | 'allInnerTexts';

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

export type ActionState = 'visible' | 'enabled' | 'editable' | 'stable';

/** Arguments of every engine operation, by name. */
export interface EngineOps {
  /** Resolve an element, wait for its states, scroll to it and return where to click. */
  target: {
    selector: string;
    states: ActionState[];
    strict?: boolean;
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
  fill: { selector: string; value: string; strict?: boolean; force?: boolean };
  /** Whether the last `fill` changed the element, so that lost input is noticed. */
  filled: { value: string };
  select: { selector: string; options: Record<string, unknown>[]; strict?: boolean };
  read: { selector: string; kind: ReadKind; name?: string; strict?: boolean };
  waitFor: {
    selector: string;
    state: 'attached' | 'detached' | 'visible' | 'hidden';
    strict?: boolean;
  };
  /** Focus an element; with `watch`, record whether it receives the next key, see `landed`. */
  focus: { selector: string; strict?: boolean; watch?: boolean };
  scroll: { selector: string; strict?: boolean };
  /** Click with synthetic DOM events; used only when the debugger is unavailable. */
  domClick: { selector: string; button?: number; count?: number; strict?: boolean };
  /** Set a value with DOM events; used only when the debugger is unavailable. */
  domFill: { selector: string; value: string; strict?: boolean };
  dispatchEvent: { selector: string; type: string; init?: object; strict?: boolean };
  snapshot: { selector?: string; depth?: number };
  /** Locators of visible elements that resemble what a selector was looking for. */
  suggest: { selector: string };
  /** Describe the element at a viewport point as a reusable selector. */
  describe: Point;
  /** Check that a selector is an iframe and optionally send its document a token to identify it. */
  frame: { selector: string; token?: string; strict?: boolean };
  /** Token this document received from its parent, if any. */
  frameToken: Record<string, never>;
  /**
   * Reveal an iframe and return where its content starts in this frame. With `point` (inside the
   * iframe) also check that nothing covers the iframe there. `scrolled` is set when revealing it
   * moved the page.
   */
  frameOrigin: { selector: string; point?: Point; strict?: boolean };
  /** Mark an element so the worker can find it through the debugger protocol. */
  mark: { selector: string; token: string; strict?: boolean };
  /** Mark every matching element; zero matches are fine. */
  markAll: { selector: string; token: string; strict?: boolean };
}

export type EngineOp = keyof EngineOps;

export interface EngineApi {
  call<K extends EngineOp>(op: K, arg: EngineOps[K], frameSeq: number): EngineReply;
}

declare global {
  // eslint-disable-next-line no-var
  var __mcpEngine: EngineApi | undefined;
}
