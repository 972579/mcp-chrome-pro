/** Where an element is in the layout, and holding a page still. */
import type { LayoutInfo } from './protocol';

/**
 * Name an element the way a stylesheet would.
 * @param element Any element.
 * @returns Tag, id and up to three classes, for example `div#main.card`.
 */
export function nameOf(element: Element): string {
  const id = element.id ? `#${element.id}` : '';
  const classes = [...element.classList].slice(0, 3).map((name) => `.${name}`);
  return `${element.localName}${id}${classes.join('')}`;
}

/** The parent in the layout: that of the slot for slotted elements, the host for shadow roots. */
export function layoutParent(element: Element): Element | null {
  const parent = element.assignedSlot ?? element.parentNode;
  const next = parent instanceof ShadowRoot ? parent.host : (parent as Element | null);
  if (!(next instanceof Element)) return null;
  return getComputedStyle(next).display === 'contents' ? layoutParent(next) : next;
}

/** Shorten the four sides of a box: one number when all are equal, two for pairs. */
function sides(style: CSSStyleDeclaration, pattern: string): string {
  const read = (side: string) => style.getPropertyValue(pattern.replace('*', side)) || '0px';
  const [top, right, bottom, left] = ['top', 'right', 'bottom', 'left'].map(read);
  if (top === bottom && right === left) return top === right ? top : `${top} ${right}`;
  return `${top} ${right} ${bottom} ${left}`;
}

/** Describe a flex or grid container. */
function container(style: CSSStyleDeclaration): string {
  const parts = style.display.includes('grid')
    ? [`columns ${style.gridTemplateColumns}`, `rows ${style.gridTemplateRows}`]
    : [style.flexDirection, style.flexWrap, `justify ${style.justifyContent}`];
  return [...parts, `align ${style.alignItems}`, `gap ${style.gap}`].join(', ').slice(0, 300);
}

/** Most elements around and in an element that are named. */
const MAX_PARENTS = 4;
const MAX_CHILDREN = 8;

/** Name an element with its size in whole pixels. */
function sizedName(element: Element): string {
  const { width, height } = element.getBoundingClientRect();
  const { display } = getComputedStyle(element);
  const kind = /flex|grid/.test(display) ? ` ${display}` : '';
  return `${nameOf(element)} ${Math.round(width)}×${Math.round(height)}${kind}`;
}

/**
 * Name what is around an element and what is directly in it, because most sizes come from there.
 * @param element Any element.
 */
function surroundings(element: Element): { parents: string[]; children: string[] } {
  const parents: string[] = [];
  for (
    let node = layoutParent(element);
    node && node !== document.documentElement && parents.length < MAX_PARENTS;
    node = layoutParent(node)
  )
    parents.push(sizedName(node));
  const inside = [...(element.shadowRoot ?? element).children].filter(
    (child) =>
      getComputedStyle(child).display !== 'none' && !/^(?:script|style)$/.test(child.localName),
  );
  const children = inside.slice(0, MAX_CHILDREN).map(sizedName);
  if (inside.length > MAX_CHILDREN) children.push(`… ${inside.length - MAX_CHILDREN} more`);
  return { parents, children };
}

/**
 * Describe the size of an element and what decides about it.
 * @param element Any element.
 */
export function layoutOf(element: Element): Omit<LayoutInfo, 'inactive'> {
  const style = getComputedStyle(element);
  const { x, y, width, height } = element.getBoundingClientRect();
  const layout = [`display ${style.display}, position ${style.position}`];
  if (/flex|grid/.test(style.display)) layout.push(`container: ${container(style)}`);
  const parent = layoutParent(element);
  const parentStyle = parent && getComputedStyle(parent);
  const inFlow = !/absolute|fixed/.test(style.position);
  if (parent && parentStyle && inFlow && /flex|grid/.test(parentStyle.display)) {
    const kind = parentStyle.display.includes('grid') ? 'grid' : 'flex';
    const own =
      kind === 'flex'
        ? `flex ${style.flex}, align-self ${style.alignSelf}`
        : `column ${style.gridColumn}, row ${style.gridRow}`;
    layout.push(`${kind} item of ${nameOf(parent)} (${container(parentStyle)}): ${own}`);
  }
  if (!inFlow) {
    const base = (element as HTMLElement).offsetParent;
    const offsets = ['top', 'right', 'bottom', 'left'].map((side) => style.getPropertyValue(side));
    layout.push(`placed in ${base ? nameOf(base) : 'the window'}: ${offsets.join(' ')}`);
  }
  if (element.scrollWidth > element.clientWidth + 1 && style.overflowX !== 'visible')
    layout.push(`content is ${element.scrollWidth}px wide, overflow-x ${style.overflowX}`);
  const round = (value: number) => Math.round(value * 100) / 100;
  return {
    element: nameOf(element),
    box: {
      x: round(x),
      y: round(y),
      width: round(width),
      height: round(height),
      margin: sides(style, 'margin-*'),
      border: sides(style, 'border-*-width'),
      padding: sides(style, 'padding-*'),
    },
    layout,
    ...surroundings(element),
  };
}

/** What can have stylesheets of its own. */
export type StyleRoot = Document | ShadowRoot;

/** The document and the open shadow roots in it. */
export function styleRoots(): StyleRoot[] {
  const roots: StyleRoot[] = [document];
  // The list grows, because shadow roots can contain others.
  for (let i = 0; i < roots.length; i += 1)
    for (const element of roots[i].querySelectorAll('*'))
      if (element.shadowRoot) roots.push(element.shadowRoot);
  return roots;
}

/** Add a sheet behind all others of a document or shadow root. */
export const adopt = (root: StyleRoot, sheet: CSSStyleSheet) =>
  (root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet]);

/** Take a sheet away again. */
export const drop = (root: StyleRoot, sheet: CSSStyleSheet) =>
  (root.adoptedStyleSheets = root.adoptedStyleSheets.filter((other) => other !== sheet));

/** Sheet that holds a page still, and where it is. */
let still: { sheet: CSSStyleSheet; roots: StyleRoot[] } | undefined;

/**
 * Hold the page still for an image, or let it go on.
 * @param on Whether animations jump to their end.
 */
export function holdStill(on: boolean): void {
  // What has changed meanwhile must be over before transitions are possible again.
  if (still) document.documentElement.getBoundingClientRect();
  still?.roots.forEach((root) => drop(root, still!.sheet));
  still = undefined;
  if (!on) return;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(
    '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;animation-iteration-count:1!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}',
  );
  still = { sheet, roots: styleRoots() };
  still.roots.forEach((root) => adopt(root, sheet));
}

/**
 * Wait until fonts and pictures are there. Pictures that load when they come into view are left out
 * while they are out of sight.
 * @param waitMs Longest time to wait.
 * @returns Number of pictures that have not loaded by then.
 */
export async function whenLoaded(waitMs: number): Promise<number> {
  const isInView = (element: Element) => {
    const { top, bottom, left, right } = element.getBoundingClientRect();
    return bottom > 0 && right > 0 && top < innerHeight && left < innerWidth;
  };
  const missing = () =>
    styleRoots()
      .flatMap((root) => [...root.querySelectorAll('img')])
      .filter((image) => !image.complete && (image.loading !== 'lazy' || isInView(image)));
  const waits: Promise<unknown>[] = missing().map(
    (image) =>
      new Promise<void>((resolve) => {
        image.addEventListener('load', () => resolve(), { once: true });
        image.addEventListener('error', () => resolve(), { once: true });
      }),
  );
  if (document.fonts.status === 'loading') waits.push(document.fonts.ready);
  if (!waits.length) return 0;
  await Promise.race([Promise.all(waits), new Promise((resolve) => setTimeout(resolve, waitMs))]);
  return missing().length;
}
