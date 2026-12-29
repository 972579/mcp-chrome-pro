/** Selectors for elements that rules apply to now, or in some other state. */
import { nestSelector, splitList } from './css-rules';

/** Parts of a selector that matter here; everything else is a part of one character. */
const SELECTOR_PARTS =
  /"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|\\.|:not\(|:(?:hover|active|focus(?:-visible|-within)?)(?![\w-])|::[\w-]+(?:\([^)]*\))?|:(?:before|after|first-line|first-letter)(?![\w-])|[^]/g;
/** Parts of elements, such as `::before`, also as they were written in earlier times. */
const PSEUDO = /^::|^:(?:before|after|first-)/;

/**
 * Change a selector so that it matches wherever the pointer and the focus are. Rules for them can be
 * tried out although nobody is there, and so can those for parts of elements, such as `::before`.
 * @param selector Selector.
 * @returns Selector for all elements that the first one may match at some time.
 */
export function inAnyState(selector: string): string {
  /** Whether each bracket that is open belongs to `:not`. */
  const open: boolean[] = [];
  return (selector.match(SELECTOR_PARTS) ?? [])
    .map((part) => {
      if (part.endsWith('(') && part.length < 6) open.push(part === ':not(');
      else if (part === ')') open.pop();
      else if (part.length > 2 && part.startsWith(':'))
        // What is excluded in this state is not excluded in another one.
        return open.filter(Boolean).length % 2 ? ':not(*)' : ':where(*)';
      return part;
    })
    .join('');
}

/** States in a selector that only the user's pointer and focus bring about. */
export const statesIn = (selector: string) => [
  ...new Set(
    (selector.match(SELECTOR_PARTS) ?? []).filter((part) => /^:(?:hover|active|focus)/.test(part)),
  ),
];

/**
 * Tell the elements of a selector from the parts of them that it is about.
 * @param selector List of selectors.
 * @returns For each one the elements, and the part, for example `::before`.
 */
export function targetsOf(selector: string): { elements: string; pseudo?: string }[] {
  return splitList(selector).map((one) => {
    const parts = one.match(SELECTOR_PARTS) ?? [];
    const pseudo = parts.findLast((part) => PSEUDO.test(part))?.replace(/^:(?!:)/, '::');
    const elements = parts.map((part) => (PSEUDO.test(part) ? ':where(*)' : part)).join('');
    return pseudo ? { elements, pseudo } : { elements };
  });
}

/**
 * The selector of a rule of the page as it would be outside of others.
 * @param rule Rule that may be nested.
 */
export function selectorOfRule(rule: CSSStyleRule): string {
  let around = rule.parentRule;
  while (around && !(around instanceof CSSStyleRule)) around = around.parentRule;
  return around ? nestSelector(selectorOfRule(around), rule.selectorText) : rule.selectorText;
}
