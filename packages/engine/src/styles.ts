/** Where an element is in the layout, and trying out styles without touching the page's own. */
import type { LayoutInfo, PreviewResult } from './protocol';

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

/**
 * Describe the size of an element and what decides about it.
 * @param element Any element.
 */
export function layoutOf(element: Element): LayoutInfo {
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
  };
}

/** Styles that are being tried out. */
interface Preview {
  id: string;
  owner: string;
  css: string;
  sheet: CSSStyleSheet;
  roots: (Document | ShadowRoot)[];
}

/** Previews of this document, oldest first. They end with the document. */
const previews: Preview[] = [];
let lastPreview = 0;
/** Elements whose styles are compared; the first ones stand for all. */
const COMPARED = 20;

/** The document and the open shadow roots in it. */
function styleRoots(): (Document | ShadowRoot)[] {
  const roots: (Document | ShadowRoot)[] = [document];
  // The list grows, because shadow roots can contain others.
  for (let i = 0; i < roots.length; i += 1)
    for (const element of roots[i].querySelectorAll('*'))
      if (element.shadowRoot) roots.push(element.shadowRoot);
  return roots;
}

/** Add a sheet behind all others of a document or shadow root. */
const adopt = (root: Document | ShadowRoot, sheet: CSSStyleSheet) =>
  (root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet]);

/** Take a sheet away again. */
const drop = (root: Document | ShadowRoot, sheet: CSSStyleSheet) =>
  (root.adoptedStyleSheets = root.adoptedStyleSheets.filter((other) => other !== sheet));

/** Sheet that holds a page still, and where it is. */
let still: { sheet: CSSStyleSheet; roots: (Document | ShadowRoot)[] } | undefined;

/**
 * Hold the page still for an image, or let it go on.
 * @param on Whether animations jump to their end.
 */
export function holdStill(on: boolean): void {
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

/** All style rules of a sheet, those inside of `@media` and the like included. */
function styleRules(rules: CSSRuleList): CSSStyleRule[] {
  return [...rules].flatMap((rule) => [
    ...(rule instanceof CSSStyleRule ? [rule] : []),
    ...('cssRules' in rule ? styleRules(rule.cssRules as CSSRuleList) : []),
  ]);
}

/**
 * The selector of a rule as it would be outside of others, whose place `&` takes.
 * @param rule Rule that may be nested.
 */
export function selectorOf(rule: CSSStyleRule): string {
  let around = rule.parentRule;
  while (around && !(around instanceof CSSStyleRule)) around = around.parentRule;
  if (!around) return rule.selectorText;
  const place = `:is(${selectorOf(around)})`;
  let isPlaced = false;
  // An `&` in a string, such as the value of an attribute, or behind a backslash is a character.
  const selector = rule.selectorText.replace(/"(?:\\.|[^"])*"|\\.|&/g, (part) => {
    if (part !== '&') return part;
    isPlaced = true;
    return place;
  });
  return isPlaced ? selector : `${place} ${selector}`;
}

/** Parts of a selector that matter for `inAnyState`; everything else is a part of one character. */
const SELECTOR_PARTS =
  /"(?:\\.|[^"])*"|\\.|:not\(|:(?:hover|active|focus(?:-visible|-within)?)(?![\w-])|::[\w-]+(?:\([^)]*\))?|[^]/g;

/**
 * Change a selector so that it matches wherever the pointer and the focus are. Rules for them can be
 * tried out although nobody is there, and so can those for parts of elements, such as `::before`.
 * @param selector Selector as the browser writes it.
 * @returns Selector for all elements that the first one may match at some time.
 */
export function inAnyState(selector: string): string {
  /** Whether each bracket that is open belongs to `:not`. */
  const open: boolean[] = [];
  return (selector.match(SELECTOR_PARTS) ?? [])
    .map((part) => {
      if (part.endsWith('(')) open.push(part === ':not(');
      else if (part === ')') open.pop();
      else if (part.length > 2 && part.startsWith(':'))
        // What is excluded in this state is not excluded in another one.
        return open.filter(Boolean).length % 2 ? ':not(*)' : ':where(*)';
      return part;
    })
    .join('');
}

/**
 * Names in the only rule of some CSS that the browser did not understand, or their values.
 * @param css The CSS.
 * @param rules Its rules.
 */
function invalidNames(css: string, rules: CSSStyleRule[]): string[] {
  if (rules.length !== 1) return [];
  const body = css.slice(css.indexOf('{') + 1, css.lastIndexOf('}'));
  const names = [...body.matchAll(/(?:^|;)\s*([\w-]+)\s*:/g)].map((match) => match[1]);
  return names.filter((name) => !rules[0].style.getPropertyValue(name));
}

/**
 * Try out styles. They come after the page's own ones in the cascade and otherwise follow the same
 * rules, so that what works here works in the stylesheet, too.
 * @param owner Who tries them, see `resetPreviews`.
 * @param css Style rules.
 * @returns What changed, and what did not and has to be explained.
 */
export function addPreview(owner: string, css: string): PreviewResult {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  const rules = styleRules(sheet.cssRules);
  if (!rules.length) throw new Error('There is no valid style rule in this CSS');
  const invalid = invalidNames(css, rules);
  if (rules.every(({ style }) => !style.length))
    throw new Error(`There is no valid declaration in this CSS. Check ${invalid.join(', ')}`);
  const all = styleRoots();
  /** What to compare. */
  const cases: { element: Element; property: string; selector: string }[] = [];
  const roots = new Set<Document | ShadowRoot>();
  const matched = new Set<Element>();
  for (const rule of rules) {
    const selector = selectorOf(rule);
    const wide = inAnyState(selector);
    const elements: Element[] = [];
    for (const root of all) {
      const found = root.querySelectorAll(wide);
      if (!found.length) continue;
      roots.add(root);
      found.forEach((element) => matched.add(element));
      // The rule has no effect on the others as they are now.
      elements.push(...root.querySelectorAll(selector));
    }
    for (const property of rule.style)
      for (const element of elements.slice(0, COMPARED))
        cases.push({ element, property, selector: rule.selectorText });
  }
  if (!matched.size) throw new Error('No element matches, so nothing was changed');

  // Transitions would show the old value for a while.
  const still = new CSSStyleSheet();
  still.replaceSync('*,*::before,*::after{transition:none!important}');
  const read = () =>
    cases.map(({ element, property }) => getComputedStyle(element).getPropertyValue(property));
  roots.forEach((root) => adopt(root, still));
  const before = read();
  roots.forEach((root) => adopt(root, sheet));
  const after = read();
  roots.forEach((root) => drop(root, still));

  const id = `p${(lastPreview += 1)}`;
  previews.push({ id, owner, css, sheet, roots: [...roots] });
  const changed = new Map<string, string>();
  const same = new Map<string, PreviewResult['same'][number]>();
  cases.forEach(({ element, property, selector }, i) => {
    const key = `${selector} ${property}`;
    if (after[i] === before[i]) {
      if (!same.has(key)) same.set(key, { selector, property, mark: element });
    } else if (!changed.has(key))
      changed.set(key, `${selector} ${property}: ${before[i]} → ${after[i]}`);
  });
  return {
    id,
    matched: matched.size,
    changed: [...changed.values()],
    same: [...same.values()],
    invalid,
  };
}

/**
 * Take styles away that were tried out.
 * @param owner Whose styles; those of others stay.
 * @param id One preview; all of the owner without it.
 * @returns Ids of the previews that ended.
 */
export function resetPreviews(owner: string, id?: string): string[] {
  const ended = previews.filter(
    (preview) => preview.owner === owner && (id === undefined || preview.id === id),
  );
  for (const preview of ended) {
    preview.roots.forEach((root) => drop(root, preview.sheet));
    previews.splice(previews.indexOf(preview), 1);
  }
  return ended.map((preview) => preview.id);
}

/**
 * The styles somebody is trying out now.
 * @param owner Whose styles.
 * @returns Id and CSS of each, oldest first.
 */
export function listPreviews(owner: string): { id: string; css: string }[] {
  return previews.filter((preview) => preview.owner === owner).map(({ id, css }) => ({ id, css }));
}
