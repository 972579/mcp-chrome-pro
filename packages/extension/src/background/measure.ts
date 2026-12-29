/** Measures how elements lie to each other, and in what their styles differ. */
import type { MeasuredBox } from '@mcp-chrome-pro/engine';
import type { Decision, Declaration } from './cascade';
import { callEngine, runEngine, type OperationContext } from './engine-client';
import { ToolError } from './errors';
import { explainMarked, type Explanation } from './explain';
import { ruleText } from './styles';

/** Most elements of one measurement. */
const MAX_BOXES = 20;
/** Edges that are this close are in line. */
const IN_LINE = 0.5;
/** Edges that are farther from each other are not meant to be in line. */
const NEARLY = 12;

const round = (value: number) => Math.round(value * 10) / 10;

/** Names of the lines that can be aligned, with the place of each. */
const LINES: Record<'across' | 'down', [string, (box: MeasuredBox) => number][]> = {
  // Elements next to each other are compared by their heights.
  across: [
    ['tops', (box) => box.y],
    ['middles', (box) => box.y + box.height / 2],
    ['bottoms', (box) => box.y + box.height],
  ],
  down: [
    ['left edges', (box) => box.x],
    ['centres', (box) => box.x + box.width / 2],
    ['right edges', (box) => box.x + box.width],
  ],
};

/** Say which edges of two boxes are in line, and which ones nearly are. */
function alignment(a: MeasuredBox, b: MeasuredBox, direction: 'across' | 'down'): string {
  const differences = LINES[direction].map(([name, at]) => ({ name, by: at(b) - at(a) }));
  const inLine = differences.filter(({ by }) => Math.abs(by) <= IN_LINE).map(({ name }) => name);
  const nearly = differences
    .filter(({ by }) => Math.abs(by) > IN_LINE && Math.abs(by) <= NEARLY)
    .map(({ name, by }) => `${name} differ by ${round(by)}`);
  return [
    ...(inLine.length ? [`${inLine.join(', ')} in line`] : []),
    ...(nearly.length ? [nearly.join(', ')] : []),
    ...(!inLine.length && !nearly.length ? ['not in line'] : []),
  ].join('; ');
}

/**
 * Describe how one box lies to another.
 * @param a First box.
 * @param b Second box.
 * @returns For example `8px to the right; tops, middles, bottoms in line`. Differences are those of
 *   the second box, to the right and down.
 */
export function relation(a: MeasuredBox, b: MeasuredBox): string {
  const [aRight, aBottom] = [a.x + a.width, a.y + a.height];
  const [bRight, bBottom] = [b.x + b.width, b.y + b.height];
  const gapX = Math.max(b.x - aRight, a.x - bRight);
  const gapY = Math.max(b.y - aBottom, a.y - bBottom);
  const isRight = b.x - aRight >= a.x - bRight;
  const isBelow = b.y - aBottom >= a.y - bBottom;
  if (gapX >= -IN_LINE && gapY < -IN_LINE)
    return `${round(gapX)}px to the ${isRight ? 'right' : 'left'}; ${alignment(a, b, 'across')}`;
  if (gapY >= -IN_LINE && gapX < -IN_LINE)
    return `${round(gapY)}px ${isBelow ? 'below' : 'above'}; ${alignment(a, b, 'down')}`;
  if (gapX >= -IN_LINE)
    return `${round(gapX)}px to the ${isRight ? 'right' : 'left'} and ${round(gapY)}px ${isBelow ? 'below' : 'above'}`;
  const inner = [
    [a, b, 'inside of it'],
    [b, a, 'around it'],
  ] as const;
  for (const [outer, box, where] of inner) {
    const space = {
      top: box.y - outer.y,
      right: outer.x + outer.width - box.x - box.width,
      bottom: outer.y + outer.height - box.y - box.height,
      left: box.x - outer.x,
    };
    if (Object.values(space).every((value) => value >= -IN_LINE)) {
      const text = Object.entries(space).map(([side, value]) => `${side} ${round(value)}`);
      return `${where}, with ${text.join(', ')} between the edges`;
    }
  }
  return `overlaps it by ${round(-gapX)}×${round(-gapY)}px`;
}

/**
 * Say what a row or column of boxes has in common.
 * @param boxes At least three boxes.
 */
export function pattern(boxes: MeasuredBox[]): string[] {
  const lines: string[] = [];
  const next = boxes.slice(1);
  const gaps = {
    row: next.map((box, i) => round(box.x - boxes[i].x - boxes[i].width)),
    column: next.map((box, i) => round(box.y - boxes[i].y - boxes[i].height)),
  };
  for (const [kind, list] of Object.entries(gaps))
    if (list.every((gap) => gap >= -IN_LINE)) {
      const isEven = Math.max(...list) - Math.min(...list) <= IN_LINE;
      lines.push(`a ${kind} with gaps of ${isEven ? `${list[0]}px` : `${list.join(', ')}px`}`);
      break;
    }
  for (const side of ['width', 'height'] as const) {
    const sizes = [...new Set(boxes.map((box) => round(box[side])))];
    lines.push(
      sizes.length === 1 ? `all ${sizes[0]}px in ${side}` : `${side}s ${sizes.join(', ')}px`,
    );
  }
  return lines;
}

/**
 * Measure elements and how they lie to each other.
 * @param ctx Tab, timeout and abort signal.
 * @param selectors Playwright selectors or refs. Each one stands for all visible elements that match.
 * @returns Boxes in the page, how each element lies to the one before it, and what a row or column
 *   of three or more has in common.
 */
export async function measure(ctx: OperationContext, selectors: string[]): Promise<object> {
  if (!selectors.length) throw new ToolError('measure needs at least one selector');
  const boxes: MeasuredBox[] = [];
  for (const selector of selectors) {
    const what = `measure "${selector}"`;
    const { value, target } = await runEngine<MeasuredBox[], 'measure'>(
      ctx,
      'measure',
      { selector, most: MAX_BOXES },
      what,
    );
    // Positions in an iframe start where it does.
    const start = { x: 0, y: 0 };
    for (const { frameId, selector: iframe } of target.path) {
      const reply = await callEngine(ctx.tabId, frameId, 'frameOrigin', { selector: iframe });
      if (reply.s !== 'ok') throw new ToolError(`${what}: the iframe has moved. Try again.`);
      const origin = reply.v as { x: number; y: number };
      start.x += origin.x;
      start.y += origin.y;
    }
    boxes.push(...value.map((box) => ({ ...box, x: box.x + start.x, y: box.y + start.y })));
  }
  const shown = boxes.slice(0, MAX_BOXES);
  const relations = shown
    .slice(1)
    .map((box, i) => `${shown[i].element} → ${box.element}: ${relation(shown[i], box)}`);
  return {
    boxes: shown.map(
      ({ element, x, y, width, height }) =>
        `${element} ${round(width)}×${round(height)} at ${round(x)},${round(y)}`,
    ),
    ...(relations.length ? { relations } : {}),
    ...(shown.length > 2 ? { together: pattern(shown) } : {}),
    ...(boxes.length > shown.length ? { more: boxes.length - shown.length } : {}),
  };
}

/** What makes an element look the way it does. Longhands, because computed values have no others. */
const VISUAL = `display position float width height min-width max-width min-height max-height
  margin-top margin-right margin-bottom margin-left padding-top padding-right padding-bottom padding-left
  border-top-width border-right-width border-bottom-width border-left-width border-top-style border-right-style
  border-bottom-style border-left-style border-top-color border-right-color border-bottom-color border-left-color
  border-top-left-radius border-top-right-radius border-bottom-right-radius border-bottom-left-radius
  background-color background-image background-size background-position-x background-position-y box-shadow opacity
  color font-family font-size font-weight font-style line-height letter-spacing text-align text-transform
  text-decoration-line text-decoration-color text-shadow text-overflow white-space-collapse text-wrap-mode vertical-align
  flex-direction flex-wrap flex-grow flex-shrink flex-basis justify-content align-items align-self align-content
  row-gap column-gap grid-template-columns grid-template-rows box-sizing overflow-x overflow-y cursor transform filter
  outline-width outline-style outline-color z-index`.split(/\s+/);

/** An element of some tab. */
export interface ElementPlace {
  ctx: OperationContext;
  selector: string;
}

/** What is known about one side of a comparison. */
interface Side {
  element: string;
  explanation: Explanation;
}

/** Look at one element for a comparison. */
async function sideOf({ ctx, selector }: ElementPlace, props: string[]): Promise<Side> {
  const token = crypto.randomUUID();
  const { value, target } = await runEngine<{ element: string }, 'layout'>(
    ctx,
    'layout',
    { selector, token },
    `compare "${selector}"`,
  );
  const explanation = await explainMarked(ctx, target.frameId, token, (explainer) =>
    explainer.explain(0, { props }),
  );
  if (!explanation) throw new ToolError(`compare "${selector}": the element is gone.`);
  return { element: value.element, explanation };
}

/** Say what decides about some longhands, in the words of the stylesheet. */
function originOf({ decisions, place }: Explanation, names: string[]): string {
  const texts = names.map((name) => {
    const { winner, inheritedFrom } = decisions.get(name) ?? ({} as Partial<Decision>);
    if (!winner) return 'not set';
    if (winner.origin === 'user-agent') return "the browser's default";
    return `${inheritedFrom === undefined ? '' : 'inherited: '}${ruleText(winner, place)}`;
  });
  return [...new Set(texts)].join(', ');
}

/**
 * Compare the styles of two elements, for example to make one look like the other.
 * @param a First element.
 * @param b Second element; it may be in another tab.
 * @returns For each difference both values, and the rules that decide. Longhands that differ for the
 *   same reason share a line.
 */
export async function compareStyles(a: ElementPlace, b: ElementPlace): Promise<object> {
  const one = await sideOf(a, VISUAL);
  const two = await sideOf(b, VISUAL);
  const [first, second] = [one.explanation, two.explanation];
  const differing = VISUAL.filter((name) => first.computed.get(name) !== second.computed.get(name));
  const groups = new Map<string, string[]>();
  const keyOf = (declaration: Declaration | undefined, name: string) =>
    declaration
      ? JSON.stringify([
          declaration.sheet,
          declaration.line,
          declaration.column,
          declaration.selector,
          declaration.name,
        ])
      : name.replace(/-(?:top|right|bottom|left)\b/g, '');
  for (const name of differing) {
    const [x, y] = [first, second].map(({ decisions }) => decisions.get(name)?.winner);
    const key = `${keyOf(x, name)} ${keyOf(y, name)}`;
    groups.set(key, [...(groups.get(key) ?? []), name]);
  }
  const differences = [...groups.values()].map((names) => {
    const values = ({ computed }: Explanation) =>
      [...new Set(names.map((name) => computed.get(name) ?? ''))].join(' ');
    const winner = first.decisions.get(names[0])?.winner ?? second.decisions.get(names[0])?.winner;
    const label =
      names.length > 1 && winner?.covers === names.length ? winner.name : names.join(', ');
    return `${label}: ${values(first)} | ${values(second)} ← ${originOf(first, names)} | ${originOf(second, names)}`;
  });
  return { elements: `${one.element} | ${two.element}`, differences };
}
