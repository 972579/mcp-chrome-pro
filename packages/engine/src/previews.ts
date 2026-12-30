/**
 * Trying out styles without touching the page's own. Whoever does so gets one stylesheet, which
 * comes after all others in the cascade and otherwise follows the same rules, so that what works
 * here works in the page's stylesheet, too.
 */
import {
  mergeRules,
  parseRules,
  rulesText,
  selectorOf,
  type Declaration,
  type Leaf,
} from './css-rules';
import { inactiveProperties } from './inactive';
import { PREVIEW_MARK } from './marks';
import type { PreviewResult, VerifyResult, WantedStyle } from './protocol';
import { inAnyState, statesIn, targetsOf } from './selectors';
import { adopt, drop, nameOf, styleRoots, type StyleRoot } from './styles';

/** Elements whose styles are compared for each rule; the first ones stand for all. */
const COMPARED = 20;
/**
 * Elements that are remembered for each rule, see `wantedStyles`. Rules in the source often reach only
 * some of them, such as all but the last one, so these are more than a few. Tables can have very many.
 */
const REMEMBERED = 50;
/** Most elements whose size is reported. */
const MAX_SIZES = 5;
/** Longest value of a shorthand that is shown as a whole. */
const MAX_VALUE_CHARS = 60;

/** One call of `css.preview`. */
interface Step {
  id: string;
  rules: Leaf[];
}

/** What somebody is trying out in this document. */
interface Trial {
  /** Oldest first. */
  steps: Step[];
  sheet: CSSStyleSheet;
  roots: Set<StyleRoot>;
}

/** By owner. They end with the document. */
const trials = new Map<string, Trial>();

/** All style rules of a sheet, those inside of `@media` and the like included. */
function styleRules(rules: CSSRuleList): CSSStyleRule[] {
  return [...rules].flatMap((rule) => [
    ...(rule instanceof CSSStyleRule ? [rule] : []),
    ...('cssRules' in rule ? styleRules(rule.cssRules as CSSRuleList) : []),
  ]);
}

/** Let the browser read CSS, without any effect on the page. */
function readSheet(css: string): CSSStyleRule[] {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  return styleRules(sheet.cssRules);
}

let scratch: CSSStyleDeclaration | undefined;
/** Longhands by declaration; the same ones are asked for again and again. */
const longhands = new Map<string, string[]>();

/**
 * Ask the browser what a declaration sets.
 * @param declaration Name and value.
 * @returns Longhands; none when the browser does not understand the name or the value.
 */
export function longhandsOf({ name, value }: Pick<Declaration, 'name' | 'value'>): string[] {
  const key = `${name}:${value}`;
  const known = longhands.get(key);
  if (known) return known;
  scratch ??= readSheet('a{}')[0].style;
  scratch.cssText = '';
  scratch.setProperty(name, value);
  const names = [...scratch];
  if (longhands.size > 2000) longhands.clear();
  longhands.set(key, names);
  return names;
}

/** What the browser makes of CSS, to see whether two texts mean the same. */
const meaningOf = (css: string) =>
  readSheet(css)
    .filter((rule) => rule.style.length)
    .map((rule) => `${rule.selectorText}{${rule.style.cssText}}`)
    .join('');

/** Rebuild a rule from what the browser has read, with the selectors and conditions around it. */
function leafOf(rule: CSSStyleRule): Leaf {
  const path: string[] = [];
  for (let node: CSSRule | null = rule; node; node = node.parentRule)
    path.unshift(
      node instanceof CSSStyleRule
        ? node.selectorText
        : node.cssText.slice(0, node.cssText.indexOf('{')).trim(),
    );
  return { path, declarations: parseRules(`a{${rule.style.cssText}}`)[0]?.declarations ?? [] };
}

/**
 * Read CSS that somebody wants to try out.
 * @param css Style rules.
 * @returns Its rules, and the declarations that the browser does not understand, which are left out.
 *   Throws when nothing is left.
 */
function rulesOf(css: string): { rules: Leaf[]; invalid: string[] } {
  const read = readSheet(css);
  if (!read.length) throw new Error('There is no valid style rule in this CSS');
  const invalid = new Set<string>();
  let rules = parseRules(css);
  for (const leaf of rules)
    leaf.declarations = leaf.declarations.filter((declaration) => {
      if (longhandsOf(declaration).length) return true;
      invalid.add(`${declaration.name}: ${declaration.value}`);
      return false;
    });
  // The browser drops rules whose selector it does not understand, and has the last word on the rest.
  if (meaningOf(rulesText(rules)) !== meaningOf(css))
    rules = [...rules.filter(({ raw }) => raw !== undefined), ...read.map(leafOf)];
  rules = rules.filter(({ raw, declarations }) => raw !== undefined || declarations.length);
  if (!rules.some(({ declarations }) => declarations.length))
    throw new Error(`There is no valid declaration in this CSS. Check ${[...invalid].join(', ')}`);
  return { rules, invalid: [...invalid] };
}

/** What several steps come to. */
const merged = (steps: Pick<Step, 'rules'>[]): Leaf[] =>
  steps.reduce<Leaf[]>((rules, step) => mergeRules(rules, step.rules, longhandsOf), []);

/**
 * Find the first elements in the document and in open shadow roots. Large pages can have very many.
 */
function findSome(roots: StyleRoot[], selector: string, most: number): Element[] {
  const found: Element[] = [];
  for (const root of roots)
    for (const element of root.querySelectorAll(selector)) {
      if (found.length >= most) return found;
      found.push(element);
    }
  return found;
}

/** Conditions around a rule that the window does not meet now. */
const unmetConditions = (path: string[]) =>
  path.filter((part) => /^@media/i.test(part) && !matchMedia(part.slice(6)).matches);

/** Name a rule by its selector, and by those around it. */
const labelOf = (path: string[]) => path.filter((part) => !part.startsWith('@')).join(' ');

/** Something whose values are compared. */
interface Target {
  element: Element;
  pseudo?: string;
}

/** Read computed values. */
const read = ({ element, pseudo }: Target, names: string[]): string[] => {
  const style = getComputedStyle(element, pseudo);
  return names.map((name) => style.getPropertyValue(name));
};

/** Stylesheet that keeps transitions off, while there is one. */
let still: CSSStyleSheet | undefined;

/**
 * Do something while transitions are off. They would show the old value for a while, and play again
 * when styles are taken away. To read what is set for the transitions themselves, see `asOnPage`.
 * @param roots Documents and shadow roots with the elements that are looked at.
 * @param work Changes and reads styles.
 */
function withoutTransitions<T>(roots: Iterable<StyleRoot>, work: () => T): T {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync('*,*::before,*::after{transition:none!important}');
  const all = [...roots];
  all.forEach((root) => adopt(root, sheet));
  still = sheet;
  try {
    const result = work();
    // The browser has to see the new styles before transitions are possible again.
    // This brings all styles up to date, but does not lay a large page out for it.
    document.getAnimations();
    return result;
  } finally {
    still = undefined;
    all.forEach((root) => drop(root, sheet));
  }
}

/**
 * Read styles as the page has them, also when transitions are off and some of the styles are about
 * them. Nothing begins to move because of that: all other values are what they are to be already.
 * @param names Properties that are read.
 * @param work Reads them, and changes nothing.
 * @returns The result of `work`.
 */
function asOnPage<T>(names: string[], work: () => T): T {
  if (!still || !names.some((name) => name.startsWith('transition'))) return work();
  const sheet = still;
  // Brings all styles up to date while transitions are still off.
  document.getAnimations();
  sheet.disabled = true;
  try {
    return work();
  } finally {
    sheet.disabled = false;
  }
}

/** Bring a stylesheet up to date with the steps, or take it away when there are none. */
function show(owner: string, trial: Trial): void {
  if (trial.steps.length) {
    trial.sheet.replaceSync(`:not(*){${PREVIEW_MARK}:1}\n${rulesText(merged(trial.steps))}`);
    for (const root of trial.roots)
      if (!root.adoptedStyleSheets.includes(trial.sheet)) adopt(root, trial.sheet);
  } else {
    trial.roots.forEach((root) => drop(root, trial.sheet));
    trials.delete(owner);
  }
}

/**
 * Describe a new value in the terms of the declaration, as long as that is short.
 * @param name Property as it was written.
 * @param names Its longhands.
 * @param before Values of the longhands and, at the end, of the property itself.
 * @param after The same after the change.
 */
function describeChange(name: string, names: string[], before: string[], after: string[]): string {
  const line = (label: string, from: string, to: string) =>
    `${label}: ${from || '(nothing)'} → ${to || '(nothing)'}`;
  const differing = names.filter((_, i) => before[i] !== after[i]);
  const [from, to] = [before.at(-1)!, after.at(-1)!];
  if (names.length === 1) return line(names[0], from, to);
  if (differing.length > 1 && from && to && Math.max(from.length, to.length) <= MAX_VALUE_CHARS)
    return line(name, from, to);
  const shown = differing.slice(0, 4).map((longhand) => {
    const i = names.indexOf(longhand);
    return line(longhand, before[i], after[i]);
  });
  return shown.join(', ') + (differing.length > shown.length ? ', …' : '');
}

/** Say how large something is and where, in whole pixels where that is exact. */
function boxText(element: Element): string {
  const round = (value: number) => Math.round(value * 10) / 10;
  const { x, y, width, height } = element.getBoundingClientRect();
  return `${round(width)}×${round(height)} at ${round(x + scrollX)},${round(y + scrollY)}`;
}

/** How far the page is wider than the window. */
const excess = () => {
  const root = document.scrollingElement ?? document.documentElement;
  return root.scrollWidth - document.documentElement.clientWidth;
};

/**
 * Try out styles, together with what the owner is trying out already.
 * @param owner Who tries them, see `resetPreviews`.
 * @param id Id for `resetPreviews`.
 * @param css Style rules.
 * @returns What changed, and what did not and why. Throws, without changing anything, when the CSS is
 *   not valid or matches nothing.
 */
export function addPreview(owner: string, id: string, css: string): PreviewResult {
  const { rules, invalid } = rulesOf(css);
  const all = styleRoots();
  const roots = new Set<StyleRoot>([document]);
  const matched = new Set<Element>();
  const waiting: string[] = [];
  /** What to compare. */
  const cases: (Target & { selector: string; declaration: Declaration; names: string[] })[] = [];
  for (const { path, declarations, raw } of rules) {
    if (raw !== undefined) continue;
    const selector = selectorOf(path);
    const any = inAnyState(selector);
    const wide: Element[] = [];
    for (const root of all) {
      const found = root.querySelectorAll(any);
      if (found.length) roots.add(root);
      for (const element of found) {
        wide.push(element);
        matched.add(element);
      }
    }
    const targets = targetsOf(selector).flatMap(({ elements, pseudo }) =>
      findSome(all, elements, COMPARED).map((element): Target => ({ element, pseudo })),
    );
    const label = labelOf(path);
    const unmet = unmetConditions(path);
    if (unmet.length && wide.length)
      waiting.push(`${label}: only in ${unmet.join(' ')}, which this window does not meet`);
    // The rule has no effect on the other elements as they are now.
    else if (wide.length && !targets.length) {
      const states = statesIn(selector);
      waiting.push(
        `${label}: only in the state ${states.join(' ')}, in which no element is now${states.includes(':hover') ? '. To see it, call page.hover() before the screenshot in the same run' : ''}`,
      );
    } else
      for (const declaration of declarations) {
        const names = longhandsOf(declaration);
        for (const target of targets.slice(0, COMPARED))
          cases.push({ ...target, selector: label, declaration, names });
      }
  }
  if (!matched.size) throw new Error('No element matches, so nothing was changed');

  const isFirst = !trials.has(owner);
  const trial = trials.get(owner) ?? { steps: [], sheet: new CSSStyleSheet(), roots: new Set() };
  roots.forEach((root) => trial.roots.add(root));
  const sized = [...new Set(cases.map(({ element }) => element))].slice(0, COMPARED);
  const properties = cases.map(({ declaration }) => declaration.name);
  const look = () =>
    asOnPage(properties, () => ({
      values: cases.map((entry) => read(entry, [...entry.names, entry.declaration.name])),
      boxes: sized.map(boxText),
      excess: excess(),
    }));
  const { before, after } = withoutTransitions(trial.roots, () => {
    const before = look();
    trial.steps.push({ id, rules });
    trials.set(owner, trial);
    show(owner, trial);
    return { before, after: look() };
  });

  const result: PreviewResult = {
    isFirst,
    matched: matched.size,
    changed: [],
    sizes: [],
    inactive: [],
    same: [],
    waiting,
    invalid,
    wanted: wantedStyles(owner, all),
  };
  /** Cases of one declaration in one rule. */
  const groups = new Map<string, ((typeof cases)[number] & { i: number })[]>();
  cases.forEach((entry, i) => {
    const key = `${entry.selector}\n${entry.declaration.name}\n${entry.declaration.value}`;
    groups.set(key, [...(groups.get(key) ?? []), { ...entry, i }]);
  });
  const reasons = new Map<Element, Record<string, string>>();
  for (const group of groups.values()) {
    const [{ selector, declaration, names, element, pseudo }] = group;
    const isNew = ({ i }: { i: number }) =>
      before.values[i].join('\n') !== after.values[i].join('\n');
    const changed = group.filter(isNew);
    const rest = group.find((entry) => !isNew(entry));
    if (!reasons.has(element)) reasons.set(element, inactiveProperties(element));
    // For shorthands only a reason that holds for all that they set counts.
    const why = pseudo
      ? pseudoReason(element, pseudo)
      : (reasons.get(element)![declaration.name] ??
        (names.every((name) => reasons.get(element)![name])
          ? reasons.get(element)![names[0]]
          : undefined));
    const label = `${selector} ${declaration.name}: ${declaration.value}`;
    if (why) result.inactive.push(`${label} has no effect on ${nameOf(element)}: ${why}`);
    else if (changed.length) {
      const { i } = changed[0];
      const share = rest ? ` (on ${changed.length} of ${group.length} elements)` : '';
      const change = describeChange(declaration.name, names, before.values[i], after.values[i]);
      result.changed.push(`${selector} ${change}${share}`);
    }
    if (rest && !why)
      result.same.push({ selector, property: declaration.name, pseudo, mark: rest.element });
  }
  sized.forEach((element, i) => {
    if (before.boxes[i] !== after.boxes[i] && result.sizes.length < MAX_SIZES)
      result.sizes.push(`${nameOf(element)}: ${before.boxes[i]} → ${after.boxes[i]}`);
  });
  if (after.excess > 1 && after.excess > before.excess)
    result.warning = `The page is ${after.excess}px wider than the window now`;
  return result;
}

/** Say why a part of an element is not shown, whatever its styles are. */
const pseudoReason = (element: Element, pseudo: string): string | undefined =>
  /^::(?:before|after)$/.test(pseudo) &&
  /^(?:none|normal)$/.test(getComputedStyle(element, pseudo).content)
    ? `${pseudo} is not shown, because it has no content. Set content: ""`
    : undefined;

/**
 * Note the values that the page has with all that an owner is trying out, so that somebody can check
 * later whether the page's own styles come to the same, see `verifyStyles`. What others try out is
 * not part of that and taken away meanwhile.
 * @param owner Whose styles.
 * @param all The document and its shadow roots, if they are known.
 * @returns For each rule and declaration the values of the first elements. Rules that apply to
 *   nothing now, for example because nobody points at it, have none.
 */
function wantedStyles(owner: string, all = styleRoots()): WantedStyle[] {
  const trial = trials.get(owner);
  if (!trial) return [];
  const note = () => wantedOf(merged(trial.steps), all);
  // Nearly always there are no others, and all styles would have to be worked out again.
  return trials.size > 1 ? withoutTrials(note, owner) : note();
}

/**
 * Note the values that rules lead to now.
 * @param rules Rules that are on the page.
 * @param all The document and its shadow roots.
 * @returns See `wantedStyles`.
 */
function wantedOf(rules: Leaf[], all: StyleRoot[]): WantedStyle[] {
  return rules.flatMap(({ path, declarations, raw }) => {
    if (raw !== undefined) return [];
    const isMet = !unmetConditions(path).length;
    return targetsOf(selectorOf(path)).flatMap(({ elements, pseudo }) => {
      const found = isMet ? findSome(all, elements, REMEMBERED) : [];
      return declarations.map((declaration): WantedStyle => {
        const names = longhandsOf(declaration);
        const values = asOnPage(names, () =>
          found.map((element) => read({ element, pseudo }, names)),
        );
        return {
          selector: elements,
          pseudo,
          label: labelOf(path),
          property: declaration.name,
          names,
          values,
        };
      });
    });
  });
}

/**
 * Take styles away that were tried out.
 * @param owner Whose styles; those of others stay.
 * @param id One step; all of the owner without it. What it had replaced comes back.
 * @returns Ids of the steps that ended, and what the page looks like with the rest.
 */
export function resetPreviews(
  owner: string,
  id?: string,
): { ended: string[]; wanted: WantedStyle[] } {
  const trial = trials.get(owner);
  if (!trial) return { ended: [], wanted: [] };
  const ended = trial.steps.filter((step) => id === undefined || step.id === id);
  if (!ended.length) return { ended: [], wanted: wantedStyles(owner) };
  withoutTransitions(trial.roots, () => {
    trial.steps = trial.steps.filter((step) => !ended.includes(step));
    show(owner, trial);
  });
  return { ended: ended.map((step) => step.id), wanted: wantedStyles(owner) };
}

/**
 * Put the steps of an owner together.
 * @param owner Whose steps.
 * @param steps All of them, oldest first, also those that are gone because the page was loaded again.
 * @returns The rules they come to, with an element that each one is about, and which steps the page
 *   has now.
 */
export function collectPreviews(
  owner: string,
  steps: { id: string; css: string }[],
): { rules: (Leaf & { element?: Element; pseudo?: string })[]; present: string[] } {
  const all = styleRoots();
  const rules = merged(steps.map(({ css }) => rulesOf(css))).map((leaf) => {
    if (leaf.raw !== undefined) return leaf;
    const selector = selectorOf(leaf.path);
    const [{ elements, pseudo }] = targetsOf(selector);
    const [element] = [...findSome(all, elements, 1), ...findSome(all, inAnyState(selector), 1)];
    return { ...leaf, element, pseudo };
  });
  return { rules, present: trials.get(owner)?.steps.map((step) => step.id) ?? [] };
}

/** Whether two values are the same but for rounding. */
function isClose(a: string, b: string): boolean {
  if (a === b) return true;
  const [numbersA, numbersB] = [a, b].map((text) => text.match(/-?[\d.]+(?=px)/g) ?? []);
  const isSameText = a.replace(/-?[\d.]+(?=px)/g, '#') === b.replace(/-?[\d.]+(?=px)/g, '#');
  return isSameText && numbersA.every((n, i) => Math.abs(Number(n) - Number(numbersB[i])) <= 0.5);
}

/**
 * Do something while the page has only its own styles, without those that anybody tries out. They
 * come back after that, except for those of a trial that `work` has ended.
 * @param work Reads styles.
 * @param kept Owner whose styles stay on the page.
 * @returns The result of `work`.
 */
function withoutTrials<T>(work: () => T, kept?: string): T {
  const sheetsOf = (without?: string) =>
    new Set([...trials].flatMap(([owner, { sheet }]) => (owner === without ? [] : [sheet])));
  const sheets = sheetsOf(kept);
  const roots = new Set<StyleRoot>([document]);
  for (const trial of trials.values()) trial.roots.forEach((root) => roots.add(root));
  return withoutTransitions(roots, () => {
    // Copies, because the lists themselves change with the page.
    const before = [...roots].map((root) => ({ root, all: [...root.adoptedStyleSheets] }));
    for (const { root, all } of before)
      root.adoptedStyleSheets = all.filter((sheet) => !sheets.has(sheet));
    try {
      return work();
    } finally {
      const left = sheetsOf();
      // In the same order, because the last one wins.
      for (const { root, all } of before)
        root.adoptedStyleSheets = all.filter((sheet) => !sheets.has(sheet) || left.has(sheet));
    }
  });
}

/**
 * Check whether the page's own styles come to what was tried out. What anybody still tries out is
 * taken away for that and comes back. Only that of the owner ends when it was compared and nothing is
 * missing.
 * @param owner Whose styles.
 * @param wanted Result of `wantedStyles` from before the page's own styles were changed.
 * @returns What is still different, and what could not be compared.
 */
export function verifyStyles(owner: string, wanted: WantedStyle[]): VerifyResult {
  const all = styleRoots();
  const result: VerifyResult = {
    checked: 0,
    missing: [],
    unchecked: [],
    partly: [],
    ended: false,
  };
  const partly = new Set<string>();
  withoutTrials(() => {
    for (const { selector, pseudo, label, property, names, values } of wanted) {
      const what = `${label} ${property}`;
      if (!values.length) {
        result.unchecked.push(what);
        continue;
      }
      result.checked += 1;
      const found = findSome(all, selector, REMEMBERED);
      if (!found.length) {
        result.missing.push({ text: `${what}: no element matches any more`, property });
        continue;
      }
      const compared = Math.min(found.length, values.length);
      const count =
        found.length < REMEMBERED
          ? found.length
          : all.reduce((sum, root) => sum + root.querySelectorAll(selector).length, 0);
      if (count > compared) partly.add(`${label}: only the first ${compared} of ${count} elements`);
      const present = asOnPage(names, () =>
        found.slice(0, values.length).map((element) => read({ element, pseudo }, names)),
      );
      const at = present.findIndex(
        (now, i) => !now.every((text, n) => isClose(text, values[i][n])),
      );
      if (at < 0) continue;
      const now = present[at];
      const text = names
        .flatMap((name, n) =>
          isClose(now[n], values[at][n]) ? [] : [`${name}: ${now[n]} instead of ${values[at][n]}`],
        )
        .slice(0, 4)
        .join(', ');
      result.missing.push({ text: `${label} ${text}`, property, pseudo, mark: found[at] });
    }
    result.ended = result.checked > 0 && !result.missing.length;
    if (result.ended) trials.delete(owner);
  });
  result.partly = [...partly];
  return result;
}
