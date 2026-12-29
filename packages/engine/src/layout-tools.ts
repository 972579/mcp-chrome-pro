/** What several checks of the layout need. */
import type { LayoutProblem } from './protocol';
import { layoutParent } from './styles';

/** What the checks need from the Playwright engine. */
export interface Tools {
  isVisible(element: Element): boolean;
  /** Point in the middle of the visible part of an element. */
  pointOf(element: Element): { x: number; y: number };
  /** What is at a point instead of the element, if anything. */
  coverAt(point: { x: number; y: number }, element: Element): Element | undefined;
  locatorOf(element: Element): string;
  /** Whether to look also for what is only a problem in the eyes of somebody who looks closely. */
  closely?: boolean;
}

/** A problem with the element it is about. */
export type Found = Omit<LayoutProblem, 'locator' | 'element'> & { element: Element };

/** What is laid out inside of an element: its shadow content first, which has the slots for the rest. */
export const childrenOf = (element: Element) => [
  ...(element.shadowRoot?.children ?? []),
  ...element.children,
];

/**
 * Find the nearest of an element and those around it that something is true for.
 * @param element Element to start from.
 * @param test Condition.
 */
export function nearest(
  element: Element,
  test: (element: Element) => boolean,
): Element | undefined {
  for (let node: Element | null = element; node; node = layoutParent(node))
    if (test(node)) return node;
  return undefined;
}

/** Whether an element or something around it keeps its place while the page scrolls. */
export const isPinned = (element: Element) =>
  !!nearest(element, (node) => /fixed|sticky/.test(getComputedStyle(node).position));

/**
 * Whether an element is kept out of sight on purpose, by a clip that leaves nothing of it. Pages do
 * this with texts that only screen readers should read.
 */
export const isClipped = (element: Element) =>
  !!nearest(element, (node) => {
    const { clip, clipPath, position } = getComputedStyle(node);
    return clipPath !== 'none' || (clip !== 'auto' && /absolute|fixed/.test(position));
  });

/** Whether a point is inside of everything around an element that hides or scrolls what sticks out. */
export function isInSight(point: { x: number; y: number }, element: Element): boolean {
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
export const showsOverflow = (style: CSSStyleDeclaration, axis: 'x' | 'y') =>
  (axis === 'x' ? style.overflowX : style.overflowY) === 'visible';
