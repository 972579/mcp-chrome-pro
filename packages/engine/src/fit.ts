/** Finds elements that do not fit into the place they have, or do not go with those next to them. */
import {
  commonParent,
  hasEdges,
  hidesBelow,
  isClipped,
  nearest,
  showsOverflow,
  visibleArea,
  type Found,
  type Tools,
} from './layout-tools';
import { layoutParent, nameOf } from './styles';

/** Differences up to this many pixels come from rounding. */
const ROUNDING = 1;
/** What sticks out by less is not seen. */
const TOLERANCE = 2;

const px = (value: string) => parseFloat(value) || 0;

/** Whether an element is where the elements around it put it, and nobody has moved it on purpose. */
function isInPlace(style: CSSStyleDeclaration): boolean {
  const margins = [style.marginTop, style.marginRight, style.marginBottom, style.marginLeft];
  return (
    !/absolute|fixed|sticky/.test(style.position) &&
    style.float === 'none' &&
    style.transform === 'none' &&
    style.translate === 'none' &&
    (style.position !== 'relative' ||
      [style.top, style.right, style.bottom, style.left].every((side) => !px(side))) &&
    margins.every((margin) => px(margin) >= 0)
  );
}

/** Where the letters of the texts directly in an element are; undefined when there are none. */
function textBox(element: Element): DOMRect | undefined {
  const texts = [...element.childNodes].filter((node) => node instanceof Text && node.data.trim());
  if (!texts.length) return undefined;
  const range = document.createRange();
  range.setStartBefore(texts[0]);
  range.setEndAfter(texts.at(-1)!);
  return range.getBoundingClientRect();
}

/**
 * Find what sticks out of its box, what a row has made narrower than it should be, and fields that
 * are a little too narrow for their value.
 * @param elements Elements to look at.
 * @param tools Playwright's checks.
 */
export function misfits(elements: Element[], tools: Tools): Found[] {
  const found: Found[] = [];
  /** What is in something that sticks out does so, too. */
  const outside = new Set<Element>();
  for (const element of elements) {
    const parent = layoutParent(element);
    if (parent && outside.has(parent)) {
      outside.add(element);
      continue;
    }
    if (!tools.isVisible(element) || !(element instanceof HTMLElement)) continue;
    const style = getComputedStyle(element);
    const squeezed = parent && squeezedBy(element, style, parent);
    if (squeezed) found.push({ problem: 'squeezed', element, detail: squeezed });
    const cut = valueCut(element);
    if (cut) found.push({ problem: 'cut text', element, detail: cut });
    if (!parent) continue;
    const detail = excessOf(element, style, parent);
    if (!detail || isClipped(element)) continue;
    outside.add(element);
    found.push({ problem: 'sticks out', element, detail });
  }
  return found;
}

/** Whether there is something to see of an element. */
const hasContent = (element: Element) =>
  hasEdges(element) ||
  !!element.textContent?.trim() ||
  !!element.querySelector('img,svg,canvas,video,input,button,select,textarea');

/**
 * Say how far an element, or the text in it, sticks out of the box around it.
 * @returns Undefined when it does not, or when that is not seen or is on purpose.
 */
function excessOf(
  element: HTMLElement,
  style: CSSStyleDeclaration,
  parent: Element,
): string | undefined {
  const around = getComputedStyle(parent);
  // Inline boxes are higher than their lines, and tables grow with what is in them.
  if (style.display === 'inline' || /^(?:inline$|table|contents)/.test(around.display))
    return undefined;
  if (/^table-/.test(style.display) || !isInPlace(style)) return undefined;
  const own = element.getBoundingClientRect();
  const box = parent.getBoundingClientRect();
  const text = textBox(element);
  // Nearly everything fits, and what is around an element takes time to find out.
  const isInside = (inner: DOMRect, outer: DOMRect) =>
    inner.left >= outer.left - TOLERANCE &&
    inner.right <= outer.right + TOLERANCE &&
    inner.top >= outer.top - TOLERANCE &&
    inner.bottom <= outer.bottom + TOLERANCE;
  const isTextInside =
    !text || (text.left >= own.left - TOLERANCE && text.right <= own.right + TOLERANCE);
  if (isTextInside && isInside(own, box)) return undefined;
  const area = visibleArea(element);
  /** The next element, when a box lies on it. */
  const nextBelow = (box: DOMRect, ...others: (Element | null)[]) =>
    others.find((other) => {
      if (!other) return false;
      const { left, right, top, bottom } = other.getBoundingClientRect();
      return (
        Math.min(box.right, right) - Math.max(box.left, left) > TOLERANCE &&
        Math.min(box.bottom, bottom) - Math.max(box.top, top) > TOLERANCE
      );
    });
  if (text && showsOverflow(style, 'x') && text.width > 2) {
    const [left, right] = [Math.max(text.left, area.x[0]), Math.min(text.right, area.x[1])];
    const over = Math.max(right - own.right, own.left - left);
    // Nobody sees where a box without edges ends, as long as there is nothing next to it.
    if (over > TOLERANCE && (hasEdges(element) || nextBelow(text, element.nextElementSibling)))
      return `its text sticks out by ${Math.round(over)}px (${Math.round(text.width)}px of text in a box of ${Math.round(own.width)}px)`;
  }
  // What makes the page itself larger is reported as such.
  if (parent === document.body || parent === document.documentElement) return undefined;
  if (!showsOverflow(around, 'x') || !showsOverflow(around, 'y')) return undefined;
  // Boxes without a height hold floats or are there only to keep things together.
  if (box.width < 2 || box.height < 2 || own.width < 2 || own.height < 2) return undefined;
  const over = {
    right: Math.min(own.right, area.x[1]) - box.right,
    left: box.left - Math.max(own.left, area.x[0]),
    bottom: Math.min(own.bottom, area.y[1]) - box.bottom,
    top: box.top - Math.max(own.top, area.y[0]),
  };
  const sides = Object.entries(over).filter(([, by]) => by > TOLERANCE);
  if (!sides.length) return undefined;
  // An empty box disturbs nobody, wherever it lies.
  const next = hasContent(element)
    ? nextBelow(own, element.nextElementSibling, parent.nextElementSibling)
    : undefined;
  if (!hasEdges(parent) && !next) return undefined;
  const amounts = sides.map(([side, by]) => `${Math.round(by)}px at the ${side}`).join(' and ');
  return `it is ${amounts} larger than ${nameOf(parent)} around it (${Math.round(box.width)}×${Math.round(box.height)}px)${next ? `, and lies on ${nameOf(next)}` : ''}`;
}

/**
 * Say that a flex container has made an element smaller than its styles want it to be.
 * @returns Undefined when it has not. A basis that is not reached is no problem, because it is meant
 *   to be a starting point.
 */
function squeezedBy(
  element: HTMLElement,
  style: CSSStyleDeclaration,
  parent: Element,
): string | undefined {
  const container = getComputedStyle(parent);
  if (!/flex/.test(container.display) || /absolute|fixed/.test(style.position)) return undefined;
  if (style.flexBasis !== 'auto' || style.flexShrink === '0') return undefined;
  const side = container.flexDirection.startsWith('column') ? 'height' : 'width';
  // The computed style has the size that came out; this has the one that was asked for.
  const wanted = element.computedStyleMap().get(side);
  if (!(wanted instanceof CSSUnitValue) || wanted.unit !== 'px') return undefined;
  const most = px(style.getPropertyValue(`max-${side}`)) || Infinity;
  const now = px(style.getPropertyValue(side));
  const missing = Math.min(wanted.value, most) - now;
  if (missing <= TOLERANCE) return undefined;
  return `it should be ${wanted.value}px ${side === 'width' ? 'wide' : 'high'} and is ${Math.round(now)}px, because ${nameOf(parent)} has no room and shrinks it. flex-shrink: 0 keeps its size`;
}

/** Fields that show only a part of their value, but could show all of it with a little more room. */
const LITTLE = 1.3;

/** Say that the value of a field does not quite fit. Long values never do, which is as it should be. */
function valueCut(element: HTMLElement): string | undefined {
  if (!(element instanceof HTMLInputElement) || document.activeElement === element)
    return undefined;
  if (!/^(?:text|search|tel|url|email|number|)$/.test(element.type) || !element.value)
    return undefined;
  const { scrollWidth, clientWidth } = element;
  if (scrollWidth <= clientWidth + ROUNDING || clientWidth < 20) return undefined;
  if (scrollWidth > clientWidth * LITTLE && !element.readOnly) return undefined;
  return `its value needs ${scrollWidth}px and it shows ${clientWidth}px`;
}

/** Whether a part of a box is in the window. */
const isInWindow = ({ top, right, bottom, left }: DOMRect) =>
  bottom >= 0 && top <= innerHeight && right >= 0 && left <= innerWidth;

/** Most texts that are compared with each other. */
const MAX_TEXTS = 3000;

/**
 * Find texts that are printed on other texts, so that neither can be read. What covers a text with a
 * background of its own, like a menu, is no such case.
 * @param elements Elements to look at.
 * @param tools Playwright's checks.
 */
export function textsOnTexts(elements: Element[], tools: Tools): Found[] {
  const texts: { element: Element; box: DOMRect }[] = [];
  for (const element of elements) {
    if (texts.length >= MAX_TEXTS) break;
    if (/^(?:OPTION|SCRIPT|STYLE|TITLE|TEXTAREA)$/.test(element.nodeName)) continue;
    // Only what can be seen now can be checked, and only that disturbs. Most of a large page cannot.
    if (!isInWindow(element.getBoundingClientRect())) continue;
    const box = textBox(element);
    if (!box || box.width < 4 || box.height < 4 || !isInWindow(box)) continue;
    if (!tools.isVisible(element) || getComputedStyle(element).opacity === '0') continue;
    texts.push({ element, box });
  }
  texts.sort((a, b) => a.box.top - b.box.top);
  const found: Found[] = [];
  for (let i = 0; i < texts.length; i += 1)
    for (let k = i + 1; k < texts.length && texts[k].box.top < texts[i].box.bottom; k += 1) {
      const [a, b] = [texts[i], texts[k]];
      if (a.element.contains(b.element) || b.element.contains(a.element)) continue;
      const width = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
      const height = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
      // The boxes of letters contain some space above and below them.
      if (width < 6 || height < Math.min(a.box.height, b.box.height) * 0.5) continue;
      const x = Math.max(a.box.left, b.box.left) + width / 2;
      const y = Math.max(a.box.top, b.box.top) + height / 2;
      const top = document.elementsFromPoint(x, y);
      const [atA, atB] = [a, b].map(({ element }) =>
        top.findIndex((node) => node === element || element.contains(node)),
      );
      if (atA < 0 || atB < 0) continue;
      const [upper, lower] = atA < atB ? [a.element, b.element] : [b.element, a.element];
      if (hidesBelow(upper, commonParent(upper, lower)) || isFaded(upper) || isFaded(lower))
        continue;
      found.push({
        problem: 'overlapping texts',
        element: upper,
        detail: `it is printed on the text of ${nameOf(lower)}, over ${Math.round(width)}×${Math.round(height)}px`,
      });
    }
  return found;
}

/** Whether an element or something around it is transparent, like the slides that wait their turn. */
const isFaded = (element: Element) =>
  !!nearest(element, (node) => Number(getComputedStyle(node).opacity) < 0.1);

/** Fewer than this many elements do not make a pattern. */
const MIN_ROW = 3;
/** Larger differences are most likely wanted. */
const MAX_SLIP = 6;

/**
 * Find rows and columns whose gaps differ, and rows whose elements are not quite in line. Whether
 * that is a mistake is for the eye to say, so this is only for parts that somebody asks about.
 * @param elements Elements to look at.
 * @param tools Playwright's checks.
 */
export function unevenRows(elements: Element[], tools: Tools): Found[] {
  const round = (value: number) => Math.round(value * 10) / 10;
  return elements.flatMap((element): Found[] => {
    const items = [...element.children].filter((child) => tools.isVisible(child));
    // One that was moved on purpose says that the others are not a plain row.
    if (items.length < 2 || !items.every((item) => isInPlace(getComputedStyle(item)))) return [];
    const boxes = items.map((item) => item.getBoundingClientRect());
    const isRow = boxes.every((box, i) => !i || box.left >= boxes[i - 1].right - ROUNDING);
    const isColumn = boxes.every((box, i) => !i || box.top >= boxes[i - 1].bottom - ROUNDING);
    if (isRow === isColumn) return [];
    const found: Found[] = [];
    const gaps = boxes
      .slice(1)
      .map((box, i) => round(isRow ? box.left - boxes[i].right : box.top - boxes[i].bottom));
    const isSameKind = items.every((item) => item.localName === items[0].localName);
    if (items.length >= MIN_ROW && isSameKind && Math.max(...gaps) - Math.min(...gaps) > ROUNDING)
      found.push({
        problem: 'uneven gaps',
        element,
        detail: `the gaps between its ${items.length} ${items[0].localName} elements are ${gaps.slice(0, 12).join(', ')}px`,
      });
    if (!isRow || getComputedStyle(element).alignItems.includes('baseline')) return found;
    const spread = (values: number[]) => Math.max(...values) - Math.min(...values);
    const lines = {
      top: spread(boxes.map(({ top }) => top)),
      middle: spread(boxes.map(({ top, bottom }) => (top + bottom) / 2)),
      bottom: spread(boxes.map(({ bottom }) => bottom)),
    };
    const least = Math.min(...Object.values(lines));
    if (least > ROUNDING && least <= MAX_SLIP)
      found.push({
        problem: 'not aligned',
        element,
        detail: `its elements are in a row, but neither their tops (${round(lines.top)}px apart), nor their middles (${round(lines.middle)}px), nor their bottoms (${round(lines.bottom)}px) are in line`,
      });
    return found;
  });
}

/** Say why an element makes a stacking context, in which the `z-index` of what is in it counts. */
function contextReason(element: Element): string | undefined {
  const style = getComputedStyle(element);
  const parent = layoutParent(element);
  const isItem = !!parent && /flex|grid/.test(getComputedStyle(parent).display);
  if (/fixed|sticky/.test(style.position)) return `position: ${style.position}`;
  if (style.zIndex !== 'auto' && (style.position !== 'static' || isItem))
    return `z-index: ${style.zIndex}`;
  if (Number(style.opacity) < 1) return `opacity: ${style.opacity}`;
  for (const name of ['transform', 'filter', 'perspective', 'clip-path', 'translate', 'scale']) {
    const value = style.getPropertyValue(name);
    if (value && value !== 'none') return name;
  }
  if (style.isolation === 'isolate') return 'isolation: isolate';
  if (style.mixBlendMode !== 'normal') return 'mix-blend-mode';
  if (/paint|layout|strict|content/.test(style.contain)) return `contain: ${style.contain}`;
  if (/transform|opacity|filter/.test(style.willChange)) return `will-change: ${style.willChange}`;
  return undefined;
}

/** The stacking contexts from the outermost one down to an element, which comes last. */
function contextsOf(element: Element): Element[] {
  const contexts = [element];
  for (let node = layoutParent(element); node; node = layoutParent(node))
    if (contextReason(node)) contexts.unshift(node);
  return contexts;
}

/**
 * Say why one element is on top of another.
 * @param element Element below.
 * @param cover Element on top.
 * @returns Text for the end of a sentence; empty when there is nothing to explain.
 */
export function stackingReason(element: Element, cover: Element): string {
  const [lower, upper] = [contextsOf(element), contextsOf(cover)];
  let at = 0;
  while (at < lower.length - 1 && at < upper.length - 1 && lower[at] === upper[at]) at += 1;
  const [below, above] = [lower[at], upper[at]];
  if (below === above) return '';
  const levelOf = (node: Element) => {
    const { zIndex } = getComputedStyle(node);
    return zIndex === 'auto' || !contextReason(node) ? 0 : Number(zIndex);
  };
  const [z, by] = [levelOf(below), levelOf(above)];
  const compared = by > z ? `z-index ${by} against ${z}` : 'it comes later in the document';
  const own = getComputedStyle(element).zIndex;
  if (below === element || own === 'auto') return ` (${compared})`;
  // The usual surprise: a high number that counts only inside of something with a low one.
  return ` (its z-index: ${own} counts only inside ${nameOf(below)}, which has ${contextReason(below)} and is below ${nameOf(above)}: ${compared})`;
}
