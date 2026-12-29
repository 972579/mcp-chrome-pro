/** Finds what is wrong with the layout of a page, as far as that can be measured. */
import type { LayoutProblem } from './protocol';
import { layoutParent, nameOf } from './styles';

/** Most problems in one answer; the first ones usually cause the others. */
const MAX_PROBLEMS = 10;
/** Most elements that are looked at. */
const MAX_ELEMENTS = 20_000;
const CONTROLS =
  'a[href],button,select,textarea,input:not([type=hidden],[type=checkbox],[type=radio],[type=file]),[role=button],[role=link],[role=tab],[role=menuitem]';

/** What is on top of a page on purpose. */
const LAYERS =
  'dialog,[role=dialog],[role=alertdialog],[aria-modal=true],[role=menu],[role=listbox],[role=tooltip]';

/** What the checks need from the Playwright engine. */
export interface Tools {
  isVisible(element: Element): boolean;
  /** Point in the middle of the visible part of an element. */
  pointOf(element: Element): { x: number; y: number };
  /** What is at a point instead of the element, if anything. */
  coverAt(point: { x: number; y: number }, element: Element): Element | undefined;
  locatorOf(element: Element): string;
}

type Found = Omit<LayoutProblem, 'locator' | 'element'> & { element: Element };

/** What is laid out inside of an element: its shadow content first, which has the slots for the rest. */
const childrenOf = (element: Element) => [
  ...(element.shadowRoot?.children ?? []),
  ...element.children,
];

/**
 * List an element and what is in it, open shadow roots included. Parents come before their children.
 * @param root Element to start from.
 */
function everything(root: Element): Element[] {
  const found: Element[] = [];
  const visit = (element: Element) => {
    if (found.length >= MAX_ELEMENTS) return;
    found.push(element);
    childrenOf(element).forEach(visit);
  };
  visit(root);
  return found;
}

/**
 * Find the nearest of an element and those around it that something is true for.
 * @param element Element to start from.
 * @param test Condition.
 */
function nearest(element: Element, test: (element: Element) => boolean): Element | undefined {
  for (let node: Element | null = element; node; node = layoutParent(node))
    if (test(node)) return node;
  return undefined;
}

/** Whether an element or something around it keeps its place while the page scrolls. */
const isPinned = (element: Element) =>
  !!nearest(element, (node) => /fixed|sticky/.test(getComputedStyle(node).position));

/**
 * Whether an element is kept out of sight on purpose, by a clip that leaves nothing of it. Pages do
 * this with texts that only screen readers should read.
 */
const isClipped = (element: Element) =>
  !!nearest(element, (node) => {
    const { clip, clipPath, position } = getComputedStyle(node);
    return clipPath !== 'none' || (clip !== 'auto' && /absolute|fixed/.test(position));
  });

/** Whether a point is inside of everything around an element that hides or scrolls what sticks out. */
function isInSight(point: { x: number; y: number }, element: Element): boolean {
  for (
    let node = layoutParent(element);
    node && node !== document.body;
    node = layoutParent(node)
  ) {
    const style = getComputedStyle(node);
    if (showsOverflow(style, 'x') && showsOverflow(style, 'y')) continue;
    const { left, right, top, bottom } = node.getBoundingClientRect();
    if (point.x < left || point.x > right || point.y < top || point.y > bottom) return false;
  }
  return true;
}

/** Whether what sticks out of an element can be seen on this axis. */
const showsOverflow = (style: CSSStyleDeclaration, axis: 'x' | 'y') =>
  (axis === 'x' ? style.overflowX : style.overflowY) === 'visible';

/**
 * Find what makes the page wider than the window.
 * @param elements Elements to look at.
 */
function overflow(elements: Element[]): Found[] {
  const root = document.scrollingElement ?? document.documentElement;
  const limit = document.documentElement.clientWidth;
  const canScroll = [document.documentElement, document.body].every(
    (element) => !element || !/hidden|clip/.test(getComputedStyle(element).overflowX),
  );
  if (root.scrollWidth <= limit + 1 || !canScroll) return [];
  // Pages in Arabic or Hebrew begin on the right and grow to the left.
  const toLeft = getComputedStyle(document.body ?? root).direction === 'rtl';
  /** How far an element sticks out of the page on the side to which it can be scrolled. */
  const excess = (element: Element) => {
    const { left, right } = element.getBoundingClientRect();
    return toLeft ? -(left + scrollX) : right + scrollX - limit;
  };
  /** Boxes that keep what is in them inside; nothing in them makes the page wider. */
  const closed = new Set<Element>();
  const found: Found[] = [];
  for (const element of elements) {
    const parent = layoutParent(element);
    if (parent && closed.has(parent)) {
      closed.add(element);
      continue;
    }
    const style = getComputedStyle(element);
    if (style.position === 'fixed' || !showsOverflow(style, 'x')) closed.add(element);
    if (style.position === 'fixed' || excess(element) <= 1) continue;
    // What is around it sticks out as well, and is reported already.
    if (parent && parent !== document.body && excess(parent) > 1) continue;
    const { width } = element.getBoundingClientRect();
    let inner = element;
    for (;;) {
      const child = childrenOf(inner).find((c) => c.getBoundingClientRect().width >= width - 2);
      if (!child) break;
      inner = child;
    }
    const inside = inner === element ? '' : `; ${nameOf(inner)} in it is as wide`;
    found.push({
      problem: 'overflow',
      element,
      detail: `ends ${Math.round(excess(element))}px to the ${toLeft ? 'left' : 'right'} of the ${limit}px wide page and is ${Math.round(width)}px wide${inside}`,
    });
  }
  return found.slice(0, 3);
}

/** Whether a page shortens a text on purpose, with an ellipsis. */
const isShortened = (style: CSSStyleDeclaration) =>
  style.textOverflow === 'ellipsis' || !/^(?:none|)$/.test(style.webkitLineClamp);

/**
 * Find texts of which a part cannot be seen.
 * @param elements Elements to look at.
 * @param tools Playwright's checks.
 */
function cutTexts(elements: Element[], tools: Tools): Found[] {
  const found: Found[] = [];
  for (const element of elements) {
    const texts = [...element.childNodes].filter(
      (node) => node instanceof Text && node.data.trim(),
    );
    if (!texts.length || /^(?:OPTION|SCRIPT|STYLE|TITLE)$/.test(element.nodeName)) continue;
    if (!tools.isVisible(element) || isClipped(element)) continue;
    const { length } = (element.textContent ?? '').trim();
    const range = document.createRange();
    range.setStartBefore(texts[0]);
    range.setEndAfter(texts.at(-1)!);
    const text = range.getBoundingClientRect();
    if (text.width < 2 || text.height < 2) continue;
    // Letters rarely fill the whole height of their line.
    const tolerance = Math.max(4, parseFloat(getComputedStyle(element).fontSize) * 0.35);
    const cell = nearest(element, (node) => node.matches('td,th'));
    const open = { x: true, y: true };
    for (let box: Element | null = element; box && (open.x || open.y); box = layoutParent(box)) {
      const style = getComputedStyle(box);
      if (isShortened(style) || box === document.body) break;
      if (showsOverflow(style, 'x') && showsOverflow(style, 'y')) continue;
      const rect = box.getBoundingClientRect();
      const left = rect.left + parseFloat(style.borderLeftWidth);
      const top = rect.top + parseFloat(style.borderTopWidth);
      const [right, bottom] = [left + box.clientWidth, top + box.clientHeight];
      const cut = { x: 0, y: 0 };
      if (open.x && !showsOverflow(style, 'x')) {
        if (/hidden|clip/.test(style.overflowX))
          cut.x = Math.max(left - text.left, text.right - right);
        // What is out of sight here can be scrolled to, or is hidden by this box alone.
        open.x = false;
      }
      if (open.y && !showsOverflow(style, 'y')) {
        if (/hidden|clip/.test(style.overflowY))
          cut.y = Math.max(top - text.top, text.bottom - bottom);
        open.y = false;
      }
      const isOutside =
        text.left >= right || text.right <= left || text.top >= bottom || text.bottom <= top;
      // Boxes of a pixel hide texts for screen readers on purpose.
      if (isOutside || box.clientWidth < 3 || box.clientHeight < 3) break;
      // A box with more in it than this text moves its content, like the head of a wide table.
      if ((box.textContent ?? '').trim().length > length * 1.5) break;
      if (cell && box !== cell && !nearest(box, (node) => node === cell)) break;
      if (cut.x <= tolerance && cut.y <= tolerance) continue;
      const amounts = [
        ...(cut.x > tolerance ? [`${Math.round(cut.x)}px of its width`] : []),
        ...(cut.y > tolerance ? [`${Math.round(cut.y)}px of its height`] : []),
      ];
      found.push({
        problem: 'cut text',
        element,
        detail: `${amounts.join(' and ')} cannot be seen, because ${box === element ? 'it' : nameOf(box)} is ${box.clientWidth}×${box.clientHeight}px with overflow hidden`,
      });
      break;
    }
  }
  return found;
}

/**
 * Find controls in the window that something else covers. What a dialog covers, or what can be
 * scrolled out from under a fixed bar, is as it should be.
 * @param elements Elements to look at.
 * @param tools Playwright's checks.
 */
function covered(elements: Element[], tools: Tools): Found[] {
  const root = document.scrollingElement ?? document.documentElement;
  const found: Found[] = [];
  for (const element of elements) {
    if (!element.matches(CONTROLS) || element.matches(':disabled') || !tools.isVisible(element))
      continue;
    const rect = element.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) continue;
    const point = tools.pointOf(element);
    if (point.x < 0 || point.y < 0 || point.x >= innerWidth || point.y >= innerHeight) continue;
    const style = getComputedStyle(element);
    if (style.opacity === '0' || style.pointerEvents === 'none') continue;
    if (isClipped(element) || !isInSight(point, element)) continue;
    const cover = tools.coverAt(point, element);
    if (!cover || nearest(element, (node) => node === cover)) continue;
    if (nearest(cover, (node) => node.matches(LAYERS))) continue;
    const area = cover.getBoundingClientRect();
    if (area.width * area.height > (innerWidth * innerHeight) / 2) continue;
    const upper = point.y < innerHeight / 2;
    const canMove = upper ? scrollY > 0 : scrollY + innerHeight < root.scrollHeight - 1;
    if (isPinned(cover) && !isPinned(element) && canMove) continue;
    found.push({ problem: 'covered', element, detail: `${nameOf(cover)} is on top of it` });
  }
  return found;
}

/** Find images that are shown in another shape than they have. */
function distorted(elements: Element[], tools: Tools): Found[] {
  return elements.flatMap((element): Found[] => {
    if (!(element instanceof HTMLImageElement) || !tools.isVisible(element)) return [];
    const { naturalWidth, naturalHeight } = element;
    const style = getComputedStyle(element);
    const [width, height] = [
      element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
    ];
    // Tiny images are used as lines and spacers, and drawings have no size of their own.
    if (naturalWidth < 8 || naturalHeight < 8 || width < 16 || height < 16) return [];
    if (style.objectFit !== 'fill' || /\.svg(?:[?#]|$)|^data:image\/svg/i.test(element.currentSrc))
      return [];
    const stretch = width / height / (naturalWidth / naturalHeight);
    if (stretch > 0.95 && stretch < 1.05) return [];
    const detail = `is ${naturalWidth}×${naturalHeight} but shown as ${Math.round(width)}×${Math.round(height)}, ${stretch > 1 ? 'too wide' : 'too high'} by ${Math.round((Math.max(stretch, 1 / stretch) - 1) * 100)}%`;
    return [{ problem: 'distorted image', element, detail }];
  });
}

/**
 * Look for problems in the layout.
 * @param root Element to look into; the page for the root element.
 * @param tools Playwright's checks.
 * @returns At most ten problems, and how many more there are.
 */
export function findProblems(
  root: Element,
  tools: Tools,
): { problems: LayoutProblem[]; more: number } {
  const elements = everything(root);
  const found = [
    ...overflow(elements),
    ...covered(elements, tools),
    ...cutTexts(elements, tools),
    ...distorted(elements, tools),
  ];
  const problems = found.slice(0, MAX_PROBLEMS).map(({ element, ...rest }) => ({
    ...rest,
    element: nameOf(element),
    locator: tools.locatorOf(element),
  }));
  return { problems, more: found.length - problems.length };
}
