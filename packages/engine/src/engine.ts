/**
 * In-page engine: Playwright's selector, visibility and accessibility code behind a small,
 * synchronous call interface.
 *
 * Runs in the extension's isolated world. It never sleeps or polls: Chrome throttles timers in
 * background tabs to about one per second, so "not ready yet" is reported to the worker, which
 * retries on its own unthrottled clock.
 */
import { refCounter } from '@injected/ariaSnapshot';
import { InjectedScript, type ElementState } from '@playwright-injected';
import { inactiveProperties } from './inactive';
import { findContent, toMarkdown } from './markdown';
import { markAttribute } from './marks';
import { compareNames, haveRun, watchTimes, type WatchedTime } from './names';
import { findProblems } from './problems';
import { skipOutside, skipRepeated, skipUnmatched, type Skip } from './skip';
import { addPreview, collectPreviews, resetPreviews, verifyStyles } from './previews';
import { holdStill, layoutOf, nameOf, whenLoaded } from './styles';
import type {
  ActedOn,
  ActionState,
  EngineOp,
  EngineOps,
  EngineReply,
  Expectation,
  FrameLabels,
  Landing,
  Point,
  ReadKind,
  Suggestions,
} from './protocol';

/** Raised when an operation should be retried later. */
class NotReady extends Error {}

/** Raised when a selector matches nothing; the worker may stop waiting once the page is idle. */
class NoMatch extends NotReady {}

/** Minimum time an animated element must keep its position before it counts as stable. */
const STABLE_MS = 30;

/** Places for a covered element in the window, as shares of its height, in the order of trying. */
const PLACES = [0.25, 0.75, 0.1, 0.9];
/** Time for what covers an element to go away by itself, as messages and loading screens do. */
const COVERED_MS = 500;
/** Pause until the page is scrolled again for an element that no place was good for. */
const UNCOVER_AGAIN_MS = 1000;
/** When to scroll covered elements to another place. */
const uncoverAt = new WeakMap<Element, number>();

/** The part of Chrome's API for injected scripts that is needed here. */
declare const chrome: { runtime: { getManifest(): { version: string } } };

/**
 * Message key a parent frame uses to tell an iframe's document apart from its siblings. It contains
 * the version because an update of the extension does not remove the engine of the old version from
 * open pages. That one still listens, and would keep the messages for this one to itself.
 */
const TOKEN_KEY = `__mcpFrameToken:${chrome.runtime.getManifest().version}`;
let receivedToken: string | undefined;
/** Called when a token arrives, by those who wait for one. */
const tokenWaits = new Set<() => void>();
/** Token of every iframe element of this document that was looked for. */
const elementTokens = new WeakMap<Element, string>();

let injected: InjectedScript | undefined;
const lastRects = new WeakMap<Element, { rect: string; at: number }>();

/**
 * Create the Playwright engine on first use.
 * @param frameSeq Number of this frame; non-zero values prefix snapshot refs (`f3e12`).
 * @returns The engine bound to this document.
 */
function engine(frameSeq: number): InjectedScript {
  injected ??= new InjectedScript(window, {
    isUnderTest: false,
    sdkLanguage: 'javascript',
    frameSeq,
    testIdAttributeName: 'data-testid',
    stableRafCount: 1,
    browserName: 'chromium',
    isUtilityWorld: true,
    customEngines: [],
  });
  return injected;
}

/**
 * Find all elements matching a selector in this frame.
 * @param selector Playwright selector.
 * @returns Matching elements in document order.
 */
function queryAll(selector: string): Element[] {
  return injected!.querySelectorAll(injected!.parseSelector(selector), document);
}

/** Lines of the error about several matches, with the number of the match. */
const LISTED_MATCH = /^ {4}(\d+)\) .*$/gm;

/**
 * Describe that a selector matches several elements. Pages often keep what they do not show, such as
 * the panels of other tabs, and snapshots leave that out, so the error says which matches are hidden.
 * If a single one is visible, it also says how to get that.
 * @param selector Playwright selector.
 * @param matches The elements it matches, more than one.
 * @returns Playwright's error with these additions. The page is not changed.
 */
function severalMatches(selector: string, matches: Element[]): Error {
  const { isElementVisible } = injected!.utils;
  const { message } = injected!.strictModeViolationError(
    injected!.parseSelector(selector),
    matches,
  );
  const listed = message.replace(LISTED_MATCH, (line, number) =>
    isElementVisible(matches[Number(number) - 1]) ? line : `${line} (hidden)`,
  );
  // The list is limited, but the visible one can come after its end.
  const first = matches.findIndex(isElementVisible);
  const isOnlyOne = first !== -1 && !matches.slice(first + 1).some(isElementVisible);
  return new Error(
    isOnlyOne
      ? `${listed}    Only one of them is visible: .filter({visible: true}) picks it.`
      : listed,
  );
}

/**
 * Find the single element an action refers to.
 * @param selector Playwright selector.
 * @param strict When not false, more than one match is an error.
 * @returns The element. Throws NotReady when nothing matches yet.
 */
function queryOne(selector: string, strict = true): Element {
  const matches = queryAll(selector);
  if (!matches.length) throw new NoMatch('no element matches');
  if (strict && matches.length > 1) throw severalMatches(selector, matches);
  return matches[0];
}

/**
 * Whether an element may be moving because an animation runs on it or on an ancestor.
 * Elements without animations are treated as stable at once, which avoids the two animation
 * frames per action that a generic check costs. Animated ones must keep their position.
 * @param element Element about to receive input.
 * @returns True while the element has to be checked again.
 */
function isMoving(element: Element): boolean {
  const animated = document.getAnimations().some((animation) => {
    if (animation.playState !== 'running') return false;
    const target = (animation.effect as KeyframeEffect | null)?.target;
    return !!target && target.contains(element);
  });
  if (!animated) return false;
  const { x, y, width, height } = element.getBoundingClientRect();
  const rect = `${x},${y},${width},${height}`;
  const last = lastRects.get(element);
  if (last?.rect === rect) return performance.now() - last.at < STABLE_MS;
  lastRects.set(element, { rect, at: performance.now() });
  return true;
}

/**
 * Throw NotReady unless the element has every requested state.
 * @param element Element to check.
 * @param states Required states.
 */
function requireStates(element: Element, states: ActionState[]): void {
  for (const state of states) {
    if (state === 'stable') {
      if (isMoving(element)) throw new NotReady('element is moving');
      continue;
    }
    if (!injected!.elementState(element, state, true).matches) {
      throw new NotReady(`element is not ${state}: ${injected!.previewNode(element)}`);
    }
  }
}

/**
 * Bring an element into the viewport without smooth scrolling.
 * @param element Element to reveal; nothing happens when it is already fully visible.
 * @returns True when something may have scrolled.
 */
function reveal(element: Element): boolean {
  const rect = element.getBoundingClientRect();
  const inside =
    rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth;
  if (inside) return false;
  element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
  const after = element.getBoundingClientRect();
  return after.x !== rect.x || after.y !== rect.y;
}

/**
 * Where the document of an iframe starts, inside the border and padding of its element.
 * @param element Iframe element.
 * @returns Position of its upper left corner in this frame's viewport.
 */
function contentOrigin(element: Element): Point {
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  return {
    x: rect.x + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
    y: rect.y + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop),
  };
}

/**
 * Scroll until a point inside an iframe can be seen. Centring the element is not enough when it is
 * larger than the window or than the box it scrolls in.
 * @param element Iframe element.
 * @param point Point in the viewport of the iframe.
 * @returns True when something has scrolled.
 */
function revealInside(element: Element, point: Point): boolean {
  const position = () => {
    const origin = contentOrigin(element);
    return { x: origin.x + point.x, y: origin.y + point.y };
  };
  const before = position();
  // Leaves an iframe that fits the window where it always was, clear of fixed page headers.
  const { width, height } = element.getBoundingClientRect();
  if (width <= innerWidth && height <= innerHeight) reveal(element);
  /** How far to scroll so that a coordinate outside of a range gets into its middle. */
  const distance = (at: number, start: number, end: number) =>
    at >= start && at < end ? 0 : at - (start + end) / 2;
  let node: Node | null = element;
  while ((node = (node as Element).assignedSlot ?? node.parentNode)) {
    if (node instanceof ShadowRoot) node = node.host;
    if (!(node instanceof Element)) break;
    // The root element scrolls the window. Boxes that cannot scroll ignore the call.
    const area =
      node === document.scrollingElement
        ? new DOMRect(0, 0, innerWidth, innerHeight)
        : node.getBoundingClientRect();
    const at = position();
    const left = distance(at.x, area.left, area.right);
    const top = distance(at.y, area.top, area.bottom);
    if (left || top) node.scrollBy({ left, top, behavior: 'instant' });
  }
  const after = position();
  return after.x !== before.x || after.y !== before.y;
}

/**
 * Whether the user can scroll a box up and down. Others can be scrolled by code only, and the user
 * could not bring back what that moves out of sight.
 * @param box Element with content; the root element stands for the page.
 * @returns False also when all of its content fits.
 */
function canScroll(box: Element): boolean {
  if (box.scrollHeight <= box.clientHeight) return false;
  if (box !== document.scrollingElement) return /auto|scroll/.test(getComputedStyle(box).overflowY);
  return ![box, document.body].some((e) => getComputedStyle(e).overflowY === 'hidden');
}

/**
 * Get an element out from under something that stays where it is when the page scrolls, such as a
 * floating button or a bar at the edge of the window. Everything happens at once, so the user sees
 * only the result, and nothing when there is no better place.
 * @param element Element that something covers.
 * @param isFree Whether nothing covers it now.
 * @returns True when the element was scrolled to a place where it is free. Otherwise everything is
 *   scrolled as it was.
 */
function uncover(element: Element, isFree: () => boolean): boolean {
  const boxes: { box: Element; top: number }[] = [];
  let node: Node | null = element;
  while ((node = (node as Element).assignedSlot ?? node.parentNode)) {
    if (node instanceof ShadowRoot) node = node.host;
    if (node instanceof Element && canScroll(node)) boxes.push({ box: node, top: node.scrollTop });
  }
  const centre = () => {
    const { top, height } = element.getBoundingClientRect();
    return top + height / 2;
  };
  for (const place of PLACES) {
    // From the inside out: each box does what it can without hiding the element behind its edges.
    for (const { box } of boxes) {
      const area = box.getBoundingClientRect();
      const half = element.getBoundingClientRect().height / 2;
      const isPage = box === document.scrollingElement;
      const wanted = innerHeight * place;
      const goal = isPage
        ? wanted
        : Math.max(area.top + half, Math.min(wanted, area.bottom - half));
      box.scrollBy({ top: centre() - goal, behavior: 'instant' });
    }
    if (isFree()) return true;
  }
  for (const { box, top } of boxes) box.scrollTo({ top, behavior: 'instant' });
  return false;
}

/**
 * Choose the point to click: the given offset, or the centre of the first visible box.
 * @param element Target element.
 * @param position Offset from the element's top-left corner.
 * @returns Point in the frame's viewport.
 */
function clickPoint(element: Element, position?: Point): Point {
  const box = element.getBoundingClientRect();
  if (position) return { x: box.x + position.x, y: box.y + position.y };
  // Inline elements that wrap have several boxes; the centre of their union may hit nothing.
  const rect = [...element.getClientRects()].find((r) => r.width > 0 && r.height > 0) ?? box;
  const left = Math.max(rect.left, 0);
  const right = Math.min(rect.right, innerWidth);
  const top = Math.max(rect.top, 0);
  const bottom = Math.min(rect.bottom, innerHeight);
  return right > left && bottom > top
    ? { x: (left + right) / 2, y: (top + bottom) / 2 }
    : { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

/**
 * Read one property of a selector's element, or of all matches.
 * @param arg Selector, property kind and attribute name.
 * @returns A JSON-serializable value.
 */
function read(arg: EngineOps['read']): unknown {
  const { selector, kind, name } = arg;
  if (kind === 'count') return queryAll(selector).length;
  if (kind === 'allTextContents') return queryAll(selector).map((e) => e.textContent ?? '');
  if (kind === 'allInnerTexts') return queryAll(selector).map((e) => (e as HTMLElement).innerText);
  if (kind === 'allBoxes')
    return queryAll(selector).map((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    });
  if (kind === 'visible' || kind === 'hidden') {
    // These never wait: a missing element is simply not visible.
    const [first] = queryAll(selector);
    const visible = !!first && injected!.elementState(first, 'visible', true).matches;
    return kind === 'visible' ? visible : !visible;
  }
  const element = queryOne(selector, arg.strict);
  const states: ReadKind[] = ['enabled', 'disabled', 'editable', 'checked'];
  if (states.includes(kind))
    return injected!.elementState(element, kind as ElementState, true).matches;
  switch (kind) {
    case 'textContent':
      return element.textContent;
    case 'innerText':
      return (element as HTMLElement).innerText;
    case 'innerHTML':
      return element.innerHTML;
    case 'outerHTML':
      return element.outerHTML;
    case 'attribute':
      return element.getAttribute(name ?? '');
    case 'inputValue': {
      const control = injected!.retarget(element, 'follow-label') as HTMLInputElement | null;
      if (!control || !('value' in control))
        throw new Error('Element is not an input, textarea or select');
      return control.value;
    }
    default: {
      const box = element.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    }
  }
}

/**
 * Click with synthetic pointer and mouse events.
 * @param element Target element.
 * @param button DOM button number (0 left, 1 middle, 2 right).
 * @param count Number of clicks.
 */
function domClick(element: Element, button: number, count: number): void {
  const { x, y } = clickPoint(element);
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: x,
    clientY: y,
    button,
  };
  for (let detail = 1; detail <= count; detail += 1) {
    element.dispatchEvent(
      new PointerEvent('pointerdown', { ...base, buttons: 1, isPrimary: true }),
    );
    element.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1, detail }));
    (element as HTMLElement).focus?.({ preventScroll: true });
    element.dispatchEvent(new PointerEvent('pointerup', { ...base, isPrimary: true }));
    element.dispatchEvent(new MouseEvent('mouseup', { ...base, detail }));
    element.dispatchEvent(
      new MouseEvent(button === 2 ? 'contextmenu' : 'click', { ...base, detail }),
    );
  }
  if (count === 2) element.dispatchEvent(new MouseEvent('dblclick', { ...base, detail: 2 }));
}

/**
 * Set a control's value with DOM events, bypassing framework value tracking.
 * @param element Input, textarea or contenteditable element.
 * @param value New value.
 */
function domFill(element: Element, value: string): void {
  if (injected!.fill(element, value) === 'done') return;
  const control = injected!.retarget(element, 'follow-label') as HTMLInputElement;
  if (!document.execCommand('insertText', false, value)) {
    if ('value' in control) control.value = value;
    else (control as HTMLElement).textContent = value;
    control.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: value }));
  }
  control.dispatchEvent(new Event('change', { bubbles: true }));
}

const PRESS_EVENTS = [
  'pointerdown',
  'mousedown',
  'pointerup',
  'mouseup',
  'click',
  'auxclick',
  'contextmenu',
];
const KEY_EVENTS = ['keydown', 'keypress', 'keyup'];

/** Ends the current watch and tells where the input went. */
let landed: (() => Landing) | undefined;

/**
 * How long a watch may keep input from other elements. Only matters when the worker disappears
 * between arming and reading a watch: the user's own clicks must not stay blocked.
 */
const GUARD_MS = 2000;

/**
 * Whether a mouse event happened outside an element's current box.
 * @param element Element that was pressed before.
 * @param event Mouse event in the same document.
 * @returns True when the element is no longer under the pointer. False when it is, and something
 *   that opened on top of it got the event.
 */
function isOutside(element: Element, event: MouseEvent): boolean {
  const { left, right, top, bottom } = element.getBoundingClientRect();
  const { clientX: x, clientY: y } = event;
  return x < left || x > right || y < top || y > bottom;
}

/**
 * Record which element receives the next mouse press or key.
 *
 * The page can move between measuring an element and the arrival of the input, for example when a
 * row is added to a list. A press that arrives at another element is therefore stopped before the
 * page's own handlers and default actions run, which makes it safe to try again. Listeners that the
 * page itself put on the window's capture phase earlier still see it. Keys are only recorded: they
 * go to the focused element, which pages move on purpose.
 * @param element Element the input is meant for.
 * @param kind Kind of input to watch.
 */
function watchInput(element: Element, kind: 'press' | 'key'): void {
  landed?.();
  const types = kind === 'press' ? PRESS_EVENTS : KEY_EVENTS;
  const receiver = injected!.retarget(element, 'button-link') ?? element;
  const focused = document.activeElement;
  const wasActive = navigator.userActivation.isActive;
  const guardUntil = performance.now() + GUARD_MS;
  let result: Landing | undefined;
  let clicked = false;
  const onInput = (event: Event) => {
    if (!event.isTrusted) return;
    const path = event.composedPath();
    const target = path[0] as Node;
    const hit = path.includes(element) || path.includes(receiver) || receiver.contains(target);
    // The time the input was made, not the time a busy page got round to it.
    const guarding = kind === 'press' && event.timeStamp < guardUntil;
    result ??= hit
      ? { at: 'target' }
      : { at: 'other', element: injected!.previewNode(target), blocked: guarding };
    if (result.at === 'other' && result.blocked && guarding) {
      event.stopImmediatePropagation();
      // A cancelled pointerdown would suppress mousedown, whose default action moves the focus.
      if (event.type !== 'pointerdown') event.preventDefault();
    }
    // Only the first click counts: clicking a label makes the browser click its control as well.
    if (event.type !== 'click' || clicked) return;
    clicked = true;
    if (result.at === 'target' && !hit && receiver.isConnected) {
      if (isOutside(receiver, event as MouseEvent)) result = { at: 'released' };
    }
  };
  types.forEach((type) => addEventListener(type, onInput, true));
  landed = () => {
    types.forEach((type) => removeEventListener(type, onInput, true));
    landed = undefined;
    if (result) return result;
    // A page may stop the events before they reach us. A press still leaves traces, and without
    // looking for them the element would be clicked twice.
    const noticed =
      document.activeElement !== focused || (!wasActive && navigator.userActivation.isActive);
    return { at: noticed ? 'target' : 'nothing' };
  };
}

/** Longest stretch between two looks that counts as observed time. */
const MAX_LOOK_GAP_MS = 200;
let lastLook = 0;
let idle = 0;

/** The control being filled and what it contained before. */
let filling: { control: Element; before: string } | undefined;

/**
 * Text a control contains.
 * @param control Input, textarea or contenteditable element.
 */
function contentOf(control: Element): string {
  return 'value' in control ? String(control.value) : (control.textContent ?? '');
}

/**
 * Time the document was observed without gaining an element. Watching starts with the first
 * failed lookup, so pages where everything is found pay nothing for it. Long gaps between looks
 * count only in part: when the computer stalls, the page has not had time to do anything either.
 * @returns Milliseconds; 0 while the document is still loading.
 */
function idleTime(): number {
  const now = performance.now();
  if (!lastLook) {
    new MutationObserver((records) => {
      const grew = records.some((record) =>
        [...record.addedNodes].some((node) => node.nodeType === Node.ELEMENT_NODE),
      );
      if (grew) idle = 0;
    }).observe(document, { childList: true, subtree: true });
  } else idle += Math.min(now - lastLook, MAX_LOOK_GAP_MS);
  lastLook = now;
  if (document.readyState !== 'complete') idle = 0;
  return idle;
}

/**
 * Forget the observed time, because something was found or a new search begins.
 */
function resetIdle(): void {
  idle = 0;
  if (lastLook) lastLook = performance.now();
}

/** How long after the last question the document is watched for changes. */
const WATCH_MS = 5000;
/** Number of times the document was seen to change, while it was watched. */
let version = 0;
let watchUntil = 0;
let changes: MutationObserver | undefined;
/** Called with the next change, by those who wait for one. */
const changeWaits = new Set<() => void>();

/**
 * Watch the document for changes of any kind, so that whoever waits for something can look again at
 * once. Not everything shows up here, for example what a stylesheet or a shadow root does. Ends by
 * itself when nobody has asked for a while, because a page that is always moving would pay for it.
 * @returns The number of changes until now.
 */
function watchChanges(): number {
  watchUntil = performance.now() + WATCH_MS;
  if (changes) return version;
  changes = new MutationObserver(() => {
    version += 1;
    [...changeWaits].forEach((wake) => wake());
    if (performance.now() < watchUntil) return;
    changes?.disconnect();
    changes = undefined;
  });
  changes.observe(document, {
    childList: true,
    subtree: true,
    attributes: true,
    characterData: true,
  });
  return version;
}

/** Elements a script is likely to look for. */
const SUGGESTABLE =
  'a,button,input,select,textarea,summary,label,h1,h2,h3,h4,th,[role],[onclick],[tabindex],[class*=btn],[class*=button]';
const MAX_SUGGESTION_CANDIDATES = 1500;
/** Words of selector syntax and of component libraries, which would match everything. */
const COMMON_WORDS = new Set(
  'internal role name text css xpath nth has label attr testid data div span input button btn el ant item wrapper container inner true false first last visible hidden type class placeholder'.split(
    ' ',
  ),
);

/**
 * Share of a text's character pairs that another text contains. Works for languages without
 * spaces between words, too.
 * @param wanted Text that was looked for.
 * @param text Text to compare with.
 * @returns 0 to 1.
 */
function similarity(wanted: string, text: string): number {
  if (!wanted || !text) return 0;
  if (text.includes(wanted) || (text.length > 1 && wanted.includes(text))) return 1;
  let hits = 0;
  for (let i = 0; i < wanted.length - 1; i += 1)
    if (text.includes(wanted.slice(i, i + 2))) hits += 1;
  return wanted.length > 1 ? hits / (wanted.length - 1) : 0;
}

/** A part of the page with no more controls than this is listed as a whole. */
const FEW_CONTROLS = 25;
/** Most controls that are listed. */
const MAX_LISTED = 15;

/**
 * Find out where a selector stops matching.
 * @param selector Playwright selector that matched nothing.
 * @returns The single element that its first steps lead to, if there is one, and the steps after it.
 */
function splitAtMissing(selector: string): { scope?: Element; rest: string } {
  const { parts } = injected!.parseSelector(selector);
  const text = (from: number) =>
    parts
      .slice(from)
      .map(({ name, source }) => `${name}=${source}`)
      .join(' >> ');
  for (let count = parts.length - 1; count > 0; count -= 1) {
    const found = injected!.querySelectorAll({ parts: parts.slice(0, count) }, document);
    if (found.length === 1) return { scope: found[0], rest: text(count) };
    // The steps after several matches could mean any of them.
    if (found.length) break;
  }
  return { rest: selector };
}

/**
 * Find visible elements that resemble what a selector describes. When its first steps lead to a part
 * of the page, such as a dialog, only that part counts, and only the steps after it.
 * @param selector Playwright selector that matched nothing.
 * @returns Up to four locators in JavaScript syntax, best first. Of a part with few controls it has
 *   all of them, because what was meant is likely to be among them.
 */
function suggest(selector: string): Suggestions {
  const { scope, rest } = splitAtMissing(selector);
  const locator = (element: Element) =>
    injected!.utils.asLocator('javascript', injected!.generateSelectorSimple(element));
  if (scope) {
    const controls = [...scope.querySelectorAll(SUGGESTABLE)].filter((element) =>
      injected!.utils.isElementVisible(element),
    );
    const ranked = rank(rest, controls);
    if (controls.length && controls.length <= FEW_CONTROLS) {
      const others = controls.filter((element) => !ranked.includes(element));
      const locators = [...ranked, ...others].map(locator);
      return { inside: nameOf(scope), locators: [...new Set(locators)].slice(0, MAX_LISTED) };
    }
    if (ranked.length)
      return { inside: nameOf(scope), locators: [...new Set(ranked.map(locator))].slice(0, 4) };
  }
  const all = [...document.querySelectorAll(SUGGESTABLE)].slice(0, MAX_SUGGESTION_CANDIDATES);
  const ranked = rank(selector, all.filter(injected!.utils.isElementVisible));
  return { locators: [...new Set(ranked.map(locator))].slice(0, 4) };
}

/**
 * Sort elements by how much they resemble what a selector describes.
 * @param selector Selector, or the part of it that matters.
 * @param candidates Visible elements.
 * @returns Those that resemble it, best first.
 */
function rank(selector: string, candidates: Element[]): Element[] {
  const { getAriaRole, getElementAccessibleNameText } = injected!.utils;
  const quoted = [...selector.matchAll(/"((?:[^"\\]|\\.)+)"|'([^']+)'/g)].map((m) => m[1] ?? m[2]);
  const phrases = quoted.map((phrase) => phrase.toLowerCase().trim()).filter(Boolean);
  const bare = selector
    .replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2');
  const words = (bare.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter(
    (word) => !COMMON_WORDS.has(word),
  );
  // The last one is that of the element itself.
  const role = [...selector.matchAll(/internal:role=(\w+)/g)].at(-1)?.[1];
  const found: { element: Element; score: number }[] = [];
  for (const element of candidates) {
    const name = getElementAccessibleNameText(element, false).toLowerCase().trim();
    const hint = (element.getAttribute('placeholder') ?? '').toLowerCase();
    const code = `${element.id} ${element.getAttribute('class') ?? ''} ${element.getAttribute('name') ?? ''}`;
    const all = `${name.slice(0, 200)} ${hint} ${code.toLowerCase()}`;
    let score =
      Math.max(0, ...phrases.map((p) => Math.max(similarity(p, name), similarity(p, hint)))) * 2;
    if (words.length) score += words.filter((word) => all.includes(word)).length / words.length;
    if (score < 0.8) continue;
    if (role && getAriaRole(element) === role) score += 0.5;
    // Long texts contain many pairs by chance.
    if (name.length > 80) score -= 0.5;
    found.push({ score, element });
  }
  return found.sort((a, b) => b.score - a.score).map(({ element }) => element);
}

/** Assertions that hold for a selector without a match, as `not` and expression. */
const TRUE_WHEN_MISSING = new Set([
  'false to.be.hidden',
  'false to.be.detached',
  'true to.be.visible',
  'true to.be.attached',
  'true to.be.in.viewport',
]);

/**
 * Check an assertion with Playwright's own matchers.
 * @param options The assertion.
 * @returns Null when it holds; rejects with NotReady and what the page has instead.
 */
async function expectation(options: Expectation): Promise<null> {
  const { selector, expression, isNot = false } = options;
  const isList = expression === 'to.have.count' || expression.endsWith('.array');
  const elements = queryAll(selector);
  if (!elements.length && !isList) {
    if (TRUE_WHEN_MISSING.has(`${isNot} ${expression}`)) return null;
    throw new NotReady('no element matches');
  }
  const element = isList ? (elements[0] ?? document.documentElement) : queryOne(selector);
  const { matches, received } = await injected!.expect(
    element,
    { ...options, isNot },
    elements,
    true,
  );
  if (matches !== isNot) return null;
  const value = received?.value;
  throw new NotReady(value === undefined ? 'it is not so' : `received ${JSON.stringify(value)}`);
}

/** Roles of elements a user operates. */
const CONTROL_ROLES = new Set(
  'button checkbox combobox gridcell link listbox menuitem menuitemcheckbox menuitemradio option radio searchbox slider spinbutton switch tab textbox treeitem'.split(
    ' ',
  ),
);

/** What Playwright keeps on an element that had a ref in a snapshot. */
const refOf = (element: Element) =>
  (element as { _ariaRef?: { ref: string; role: string; name: string } })._ariaRef;

/** What an element is and what it is called, as snapshots say it. */
function meaningOf(element: Element): { role: string; name: string } {
  const { getAriaRole, getElementAccessibleNameText, normalizeWhiteSpace } = injected!.utils;
  return {
    role: getAriaRole(element) ?? 'generic',
    name: normalizeWhiteSpace(getElementAccessibleNameText(element, false)),
  };
}

/** When the latest snapshot was taken, by the clock of `performance.now()`. */
let snapshotAt = 0;

/** When the last snapshot that showed a ref was taken. */
const seenAt = (ref: string): number =>
  injected!._lastAriaSnapshotForQuery?.info.get(ref)?.seenAt ?? snapshotAt;

/**
 * Times that are not those that a ref was given for, by what Playwright keeps of the ref, and since
 * when they are watched.
 */
const clocks = new WeakMap<object, { since: number; times: WatchedTime[] }>();

/**
 * Find out whether the times in a name run. A list that uses its buttons again can show a time that is
 * as far from the earlier one as if a clock had run, so only what goes on now is taken for a clock.
 * @param known What Playwright keeps of the ref.
 * @param name Name of the element now. It differs from the known one only in times.
 * @param seenAt When the last snapshot with the ref was taken. What was seen before that does not count,
 *   because the name may have changed for another reason since.
 * @returns False when a time that has changed stands still. Throws NotReady while it is not known.
 */
function isRunning(known: { name: string }, name: string, seenAt: number): boolean {
  const now = performance.now();
  const earlier = clocks.get(known);
  const watch = earlier && earlier.since >= seenAt ? earlier : { since: now, times: undefined };
  const times = watchTimes(watch.times, name, now);
  clocks.set(known, { since: watch.since, times });
  const runs = haveRun(known.name, times, now);
  if (runs !== undefined) return runs;
  throw new NotReady(
    `it was called ${JSON.stringify(known.name)} and is ${JSON.stringify(name)} now, and it is not known yet whether that is a clock that runs`,
  );
}

/**
 * Whether a ref still stands for what the snapshot with it said. Pages use elements again, for
 * example for another row of a list, and a ref must not lead to a "Delete" that was a "View" then.
 * @param element Element that had the ref.
 * @param seenAt When the last snapshot that showed it was taken.
 * @returns The answer. Throws NotReady while it depends on a time that has to be watched first.
 */
function isSame(element: Element, seenAt: number): boolean {
  // Playwright gives iframes no name.
  if (/^I?FRAME$/.test(element.nodeName)) return true;
  const known = refOf(element)!;
  const { role, name } = meaningOf(element);
  if (role !== known.role) return false;
  const likeness = compareNames(known.name, name, performance.now() - seenAt);
  return likeness === 'same' || (likeness === 'clock' && isRunning(known, name, seenAt));
}

/**
 * Refs that a script has acted on since the latest snapshot, and which script that was. A step may
 * change what an element is called, as "Play" becomes "Pause", and the script that did it can go on
 * with the ref. Nobody else can: they know only the name that they have read.
 */
const acted = new Map<string, string>();

/**
 * Do something to the element of a selector. A ref must still stand for what the script has read,
 * because the page may have changed since the snapshot without anybody looking.
 * @param target Playwright selector, whether more than one match is an error (it is unless `strict`
 *   is false), and the script that acts.
 * @param act What to do; may throw NotReady to be called again later.
 * @returns The result of `act`. Throws when the element has become something else, unless the same
 *   script has acted on it before.
 */
function actOn<T>({ selector, strict, script }: ActedOn, act: (element: Element) => T): T {
  const element = queryOne(selector, strict);
  const ref = /^aria-ref=(\S+)$/.exec(selector)?.[1];
  const isOwn = !!ref && script !== undefined && acted.get(ref) === script;
  if (ref && !isOwn && !isSame(element, seenAt(ref))) {
    const describe = ({ role, name }: { role: string; name: string }) =>
      `${role} ${JSON.stringify(name.length > 80 ? `${name.slice(0, 80)}…` : name)}`;
    const locator = injected!.utils.asLocator(
      'javascript',
      injected!.generateSelectorSimple(element),
    );
    throw new Error(
      `the page has changed: ${ref} was ${describe(refOf(element)!)} and is ${describe(meaningOf(element))} now, so nothing was done. Take a new snapshot, or use page.${locator} if that is what you want`,
    );
  }
  const result = act(element);
  if (ref && script !== undefined) acted.set(ref, script);
  return result;
}

/** Stands for an element that is no longer what it was; refs to it are gone. */
const GONE = document.createElement('i');

/**
 * Keep the ref of an element that the latest snapshot does not show. Names take a while to work
 * out, so this looks whether the element is still the same only when the ref is used, and once for
 * each snapshot: a button may change its name when it is pressed.
 * @param kept Element that had the ref.
 * @param seenAt When the last snapshot that showed it was taken.
 */
function keepRef(kept: Element, seenAt: number) {
  let same: boolean | undefined;
  return {
    kept,
    seenAt,
    get element() {
      return (same ??= isSame(kept, seenAt)) ? kept : GONE;
    },
  };
}

/**
 * Take a snapshot. Refs of earlier ones stay valid as long as their elements are on the page with
 * the same role and name, also when this one shows only a part of it or what was searched.
 * @param root Element to start from.
 * @param skip Says what to leave out.
 * @param depth Levels to show; all without it.
 * @returns The snapshot as text.
 */
function takeAria(root: Element, skip: Skip, depth?: number): string {
  acted.clear();
  const earlier = injected!._lastAriaSnapshotForQuery?.info;
  const earlierAt = snapshotAt;
  const text = injected!.ariaSnapshot(root, { mode: 'ai', depth, skip });
  snapshotAt = performance.now();
  const info = injected!._lastAriaSnapshotForQuery!.info;
  for (const [ref, entry] of earlier ?? []) {
    if (info.has(ref)) continue;
    const element = entry.kept ?? entry.element;
    // An element with another ref has been seen to be something else.
    if (element.isConnected && refOf(element)?.ref === ref)
      info.set(ref, keepRef(element, entry.seenAt ?? earlierAt));
  }
  return text;
}

/**
 * Take a snapshot and find the controls that the user can see now.
 * @returns Boxes of the controls and of the iframes in the viewport.
 */
function labels(): FrameLabels {
  const { getAriaRole, getElementAccessibleNameText } = injected!.utils;
  const root = document.body ?? document.documentElement;
  const text = takeAria(root, skipOutside());
  const result: FrameLabels = { boxes: [], frames: [] };
  const labelled = new Set<Element>();
  for (const line of text.split('\n')) {
    const ref = /\[ref=(\w+)\]/.exec(line)?.[1];
    if (!ref) continue;
    const [element] = queryAll(`aria-ref=${ref}`);
    if (!element) continue;
    const { x, y, width, height } = element.getBoundingClientRect();
    if (width < 4 || height < 4 || x + width <= 0 || y + height <= 0) continue;
    if (x >= innerWidth || y >= innerHeight) continue;
    if (element instanceof HTMLIFrameElement || element instanceof HTMLFrameElement) {
      result.frames.push({
        ref,
        ...contentOrigin(element),
        width: element.clientWidth,
        height: element.clientHeight,
      });
      continue;
    }
    const role = getAriaRole(element) ?? 'generic';
    // The text and icons inside a control belong to it.
    const inside = [...labelled].some(
      (control) => control !== element && control.contains(element),
    );
    if (inside && !CONTROL_ROLES.has(role)) continue;
    if (!CONTROL_ROLES.has(role) && !line.includes('[cursor=pointer]')) continue;
    // What something else covers cannot be clicked, so it needs no label.
    const point = clickPoint(element);
    if (injected!.expectHitTarget(point, element) !== 'done') continue;
    labelled.add(element);
    const name = getElementAccessibleNameText(element, false).replace(/\s+/g, ' ').trim();
    result.boxes.push({ ref, role, name: name.slice(0, 80), x, y, width, height });
  }
  return result;
}

/**
 * Get the token of an iframe element, see the operation `frame`.
 * @param arg Selector of the element, the token for one that has none yet, and whether to pass the
 *   token on to the document in it.
 * @returns The token the element has now; throws when it is not an iframe.
 */
function frameTokenOf({ selector, token, send, strict }: EngineOps['frame']): string {
  const element = queryOne(selector, strict);
  if (!(element instanceof HTMLIFrameElement || element instanceof HTMLFrameElement)) {
    throw new Error(`frameLocator needs an iframe, got ${injected!.previewNode(element)}`);
  }
  const known = elementTokens.get(element) ?? token;
  elementTokens.set(element, known);
  if (send) element.contentWindow?.postMessage({ [TOKEN_KEY]: known }, '*');
  return known;
}

/**
 * Mark several elements for one call of the worker.
 * @param token Token of the mark.
 * @returns Marks an element, if it is not yet, and returns its number.
 */
function numberElements(token: string): (element: Element) => number {
  const numbers = new Map<Element, number>();
  return (element) => {
    let number = numbers.get(element);
    if (number === undefined) {
      numbers.set(element, (number = numbers.size));
      element.setAttribute(markAttribute(token), String(number));
    }
    return number;
  };
}

const operations: { [K in EngineOp]: (arg: EngineOps[K]) => unknown } = {
  target({ states, position, force, watch, ...target }) {
    return actOn(target, (element) => {
      if (!force) requireStates(element, states);
      reveal(element);
      let point = clickPoint(element, position);
      if (!force) {
        const receiver = injected!.retarget(element, 'button-link') ?? element;
        const hit = injected!.expectHitTarget(point, receiver);
        if (hit !== 'done') {
          const isFree = () => {
            point = clickPoint(element, position);
            return injected!.expectHitTarget(point, receiver) === 'done';
          };
          const now = performance.now();
          const due = uncoverAt.get(element) ?? now + COVERED_MS;
          uncoverAt.set(element, now < due ? due : now + UNCOVER_AGAIN_MS);
          if (now < due || !uncover(element, isFree))
            throw new NotReady(`${hit.hitTargetDescription} covers the element`);
        }
        uncoverAt.delete(element);
      }
      if (watch) watchInput(element, 'press');
      return point;
    });
  },
  filled({ value }) {
    if (!filling) return true;
    const { control, before } = filling;
    const now = contentOf(control);
    // Pages may reformat what is typed, so any change counts.
    return now !== before || now === value || !control.isConnected;
  },
  landed() {
    // Undefined in a document that replaced the clicked one, which means the click worked.
    return landed?.() ?? { at: 'target' };
  },
  fill({ value, force, ...target }) {
    return actOn(target, (element) => {
      if (!force) requireStates(element, ['visible', 'enabled', 'editable']);
      const control = injected!.retarget(element, 'follow-label') ?? element;
      filling = { control, before: contentOf(control) };
      return injected!.fill(element, value);
    });
  },
  select({ options, ...target }) {
    return actOn(target, (element) => {
      requireStates(element, ['visible', 'enabled']);
      const result = injected!.selectOptions(element, options);
      if (result === 'error:optionsnotfound') throw new NotReady('the option does not exist yet');
      if (result === 'error:optionnotenabled') throw new NotReady('the option is disabled');
      if (typeof result === 'string') throw new NotReady('element was replaced');
      return result;
    });
  },
  read,
  waitFor({ selector, state, strict }) {
    const matches = queryAll(selector);
    if (state === 'detached') {
      if (matches.length) throw new NotReady('element is still attached');
      return null;
    }
    if (state === 'hidden') {
      if (matches.some((e) => injected!.elementState(e, 'visible', true).matches)) {
        throw new NotReady('element is still visible');
      }
      return null;
    }
    const element = queryOne(selector, strict);
    if (state === 'visible') requireStates(element, ['visible']);
    return null;
  },
  focus({ watch, ...target }) {
    return actOn(target, (element) => {
      (element as HTMLElement).focus();
      if (watch) watchInput(element, 'key');
      return null;
    });
  },
  scroll({ selector, strict }) {
    reveal(queryOne(selector, strict));
    return null;
  },
  domClick({ button = 0, count = 1, ...target }) {
    actOn(target, (element) => domClick(element, button, count));
    return null;
  },
  domFill({ value, ...target }) {
    return actOn(target, (element) => {
      requireStates(element, ['visible', 'enabled', 'editable']);
      domFill(element, value);
      return null;
    });
  },
  dispatchEvent({ type, init, ...target }) {
    actOn(target, (element) => injected!.dispatchEvent(element, type, init));
    return null;
  },
  selectText({ selector, strict }) {
    const element = queryOne(selector, strict);
    requireStates(element, ['visible']);
    injected!.selectText(element);
    return null;
  },
  expect: expectation,
  markdown({ selector, links, strict }) {
    return toMarkdown(queryOne(selector, strict), { links });
  },
  content({ links }) {
    return toMarkdown(findContent(), { links });
  },
  labels,
  snapshot({ selector, depth, search, exact }) {
    const root = selector ? queryOne(selector) : (document.body ?? document.documentElement);
    const skip = search === undefined ? skipRepeated() : skipUnmatched(search, exact);
    return takeAria(root, skip, depth);
  },
  suggest({ selector }) {
    return suggest(selector);
  },
  layout({ selector, token, strict }) {
    const element = queryOne(selector, strict);
    if (token) element.setAttribute(markAttribute(token), '');
    return { ...layoutOf(element), inactive: inactiveProperties(element) };
  },
  measure({ selector, most }) {
    const matches = queryAll(selector);
    if (!matches.length) throw new NoMatch('no element matches');
    const visible = matches.filter((element) => injected!.utils.isElementVisible(element));
    if (!visible.length) throw new NotReady('no matching element is visible');
    return visible.slice(0, most).map((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { element: nameOf(element), x, y, width, height };
    });
  },
  problems({ selector, closely, strict }) {
    const root = queryOne(selector, strict);
    const { asLocator, isElementVisible } = injected!.utils;
    const page = document.scrollingElement ?? document.documentElement;
    const found = findProblems(root, {
      // The second question is about what is folded away, for example in a closed <details>.
      isVisible: (element) => isElementVisible(element) && element.checkVisibility(),
      pointOf: clickPoint,
      coverAt(point, element) {
        const receiver = injected!.retarget(element, 'button-link') ?? element;
        if (injected!.expectHitTarget(point, receiver) === 'done') return undefined;
        let hit = document.elementFromPoint(point.x, point.y);
        // A document names only the host of what is in a shadow root.
        for (;;) {
          const inner = hit?.shadowRoot?.elementFromPoint(point.x, point.y);
          if (!inner || inner === hit) return hit ?? undefined;
          hit = inner;
        }
      },
      locatorOf: (element) => asLocator('javascript', injected!.generateSelectorSimple(element)),
      closely,
    });
    return {
      viewport: { width: document.documentElement.clientWidth, height: innerHeight },
      page: { width: page.scrollWidth, height: page.scrollHeight },
      ...found,
    };
  },
  still({ on }) {
    holdStill(on);
    return null;
  },
  loaded({ waitMs }) {
    return whenLoaded(waitMs);
  },
  preview({ owner, id, css, token }) {
    const result = addPreview(owner, id, css);
    const number = numberElements(token);
    return {
      ...result,
      same: result.same.map((entry) => ({ ...entry, mark: number(entry.mark as Element) })),
    };
  },
  previewReset({ owner, id }) {
    return resetPreviews(owner, id);
  },
  previewCollect({ owner, steps, token }) {
    const { rules, present } = collectPreviews(owner, steps);
    const number = numberElements(token);
    return {
      rules: rules.map(({ element, ...rule }) => ({
        ...rule,
        mark: element ? number(element) : undefined,
      })),
      present,
    };
  },
  previewVerify({ owner, wanted, token }) {
    const result = verifyStyles(owner, wanted);
    const number = numberElements(token);
    return {
      ...result,
      missing: result.missing.map((entry) => ({
        ...entry,
        mark: entry.mark ? number(entry.mark as Element) : undefined,
      })),
    };
  },
  describe({ x, y }) {
    const element = document.elementFromPoint(x, y);
    if (!element) return null;
    return {
      selector: injected!.generateSelectorSimple(element),
      preview: injected!.previewNode(element),
      origin: element instanceof HTMLIFrameElement ? contentOrigin(element) : undefined,
    };
  },
  frame: frameTokenOf,
  frameTokens({ requests, send }) {
    return requests.map((request) => {
      try {
        return frameTokenOf({ ...request, send });
      } catch {
        return null;
      }
    });
  },
  frameToken({ expected, waitMs = 0 }) {
    if (receivedToken && expected.includes(receivedToken)) return receivedToken;
    if (!waitMs) return receivedToken ?? null;
    return new Promise<string | null>((resolve) => {
      const end = () => {
        clearTimeout(timer);
        tokenWaits.delete(end);
        resolve(receivedToken ?? null);
      };
      const timer = setTimeout(end, waitMs);
      tokenWaits.add(end);
    });
  },
  changed({ since, waitMs }) {
    const now = watchChanges();
    if (since !== undefined && since !== now) return now;
    return new Promise<number>((resolve) => {
      const end = () => {
        clearTimeout(timer);
        changeWaits.delete(end);
        resolve(version);
      };
      const timer = setTimeout(end, waitMs);
      changeWaits.add(end);
    });
  },
  frameOrigin({ selector, reveal: wanted, point, strict }) {
    const element = queryOne(selector, strict);
    const scrolled = !!wanted && revealInside(element, wanted);
    const origin = contentOrigin(element);
    if (scrolled) return { ...origin, scrolled };
    if (point) {
      const hit = injected!.expectHitTarget(
        { x: origin.x + point.x, y: origin.y + point.y },
        element,
      );
      if (hit !== 'done') throw new NotReady(`${hit.hitTargetDescription} covers the iframe`);
    }
    return origin;
  },
  mark({ selector, token, strict }) {
    queryOne(selector, strict).setAttribute(markAttribute(token), '');
    return null;
  },
  unmark({ tokens }) {
    for (const name of tokens.map(markAttribute))
      queryAll(`[${name}]`).forEach((element) => element.removeAttribute(name));
    return null;
  },
  markAll({ selector, token }) {
    queryAll(selector).forEach((element) => element.setAttribute(markAttribute(token), ''));
    return null;
  },
};

if (!globalThis.__mcpEngine) {
  // Capture phase plus stopImmediatePropagation keeps the message away from most page code.
  addEventListener(
    'message',
    (event) => {
      const token = (event.data as Record<string, unknown> | null)?.[TOKEN_KEY];
      if (typeof token !== 'string' || event.source !== parent) return;
      event.stopImmediatePropagation();
      receivedToken = token;
      [...tokenWaits].forEach((end) => end());
    },
    true,
  );
  const succeeded = (v: unknown): EngineReply => {
    resetIdle();
    return { s: 'ok', v };
  };
  const failed = (error: unknown): EngineReply => {
    if (error instanceof NotReady) {
      const idleMs = error instanceof NoMatch ? idleTime() : undefined;
      return { s: 'wait', why: error.message, idleMs, version: watchChanges() };
    }
    return { s: 'error', message: error instanceof Error ? error.message : String(error) };
  };
  globalThis.__mcpEngine = {
    call(op, arg, frameSeq, refs = 0) {
      try {
        engine(frameSeq);
        // Refs of an earlier document must not lead to an element of this one.
        refCounter.last = Math.max(refCounter.last, refs);
        const v = (operations[op] as (a: typeof arg) => unknown)(arg);
        // Waiting for a change is part of looking for something, so it does not end the search.
        if (op === 'changed') return Promise.resolve(v).then((now) => ({ s: 'ok', v: now }));
        if (op === 'snapshot' || op === 'labels')
          return { ...succeeded(v), refs: refCounter.last } as EngineReply;
        return v instanceof Promise ? v.then(succeeded, failed) : succeeded(v);
      } catch (error) {
        return failed(error);
      }
    },
  };
}
