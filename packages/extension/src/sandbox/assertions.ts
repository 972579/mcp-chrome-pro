/** `expect` for scripts: Playwright's assertions, which wait until they hold, and simple values. */
import type { Expectation, ExpectedText } from '@mcp-chrome-pro/engine';
import { globToRegex } from '../url-pattern';

type Options = Record<string, any>;
type Text = string | RegExp;

/** What assertions need to know about a locator or page. */
export interface Subject {
  /** How the subject is written in errors. */
  name: string;
  kind: 'locator' | 'page';
  /** Wait until an assertion holds; rejects with what the page has instead. */
  check: (
    expectation: Omit<Expectation, 'selector'>,
    what: string,
    options: Options,
  ) => Promise<void>;
}

/** Shown value of an argument in an error. */
function show(value: unknown): string {
  if (value instanceof RegExp || typeof value === 'function') return String(value);
  if (Array.isArray(value)) return `[${value.map(show).join(', ')}]`;
  return JSON.stringify(value) ?? String(value);
}

/**
 * Describe expected text for Playwright's matcher.
 * @param value Text or regular expression.
 * @param options How to compare.
 */
function expected(value: Text, options: Partial<ExpectedText> = {}): ExpectedText {
  if (!(value instanceof RegExp)) return { string: String(value), ...options };
  const { ignoreCase } = options;
  return { regexSource: value.source, regexFlags: value.flags, ignoreCase };
}

type Matcher = (...args: any[]) => Omit<Expectation, 'selector' | 'isNot'>;

/** Matcher of a state that has an option of the same name to ask for the opposite. */
const state =
  (option: string, yes: string, no: string): Matcher =>
  (options: Options = {}) => ({ expression: options[option] === false ? no : yes });

/** Matcher of one text, or of a list with one text per element. */
const texts =
  (single: string, list: string, compare: Partial<ExpectedText>): Matcher =>
  (value: Text | Text[], { ignoreCase, useInnerText }: Options = {}) => ({
    expression: Array.isArray(value) ? list : single,
    expectedText: [value].flat().map((v) => expected(v, { ...compare, ignoreCase })),
    useInnerText,
  });

const words = { normalizeWhiteSpace: true };
const LOCATOR_MATCHERS: Record<string, Matcher> = {
  toBeVisible: state('visible', 'to.be.visible', 'to.be.hidden'),
  toBeHidden: () => ({ expression: 'to.be.hidden' }),
  toBeEnabled: state('enabled', 'to.be.enabled', 'to.be.disabled'),
  toBeDisabled: () => ({ expression: 'to.be.disabled' }),
  toBeEditable: state('editable', 'to.be.editable', 'to.be.readonly'),
  toBeAttached: state('attached', 'to.be.attached', 'to.be.detached'),
  toBeEmpty: () => ({ expression: 'to.be.empty' }),
  toBeFocused: () => ({ expression: 'to.be.focused' }),
  toBeChecked: ({ checked, indeterminate }: Options = {}) => ({
    expression: 'to.be.checked',
    expectedValue: { checked, indeterminate },
  }),
  toBeInViewport: ({ ratio }: Options = {}) => ({
    expression: 'to.be.in.viewport',
    expectedNumber: ratio,
  }),
  toHaveText: texts('to.have.text', 'to.have.text.array', words),
  toContainText: texts('to.have.text', 'to.contain.text.array', { ...words, matchSubstring: true }),
  toHaveValue: texts('to.have.value', 'to.have.value', {}),
  toHaveValues: texts('to.have.values', 'to.have.values', {}),
  toHaveClass: texts('to.have.class', 'to.have.class.array', {}),
  toContainClass: texts('to.contain.class', 'to.contain.class.array', {}),
  toHaveId: texts('to.have.id', 'to.have.id', {}),
  toHaveRole: texts('to.have.role', 'to.have.role', {}),
  toHaveAccessibleName: texts('to.have.accessible.name', 'to.have.accessible.name', words),
  toHaveAccessibleDescription: texts(
    'to.have.accessible.description',
    'to.have.accessible.description',
    words,
  ),
  toHaveCount: (count: number) => ({ expression: 'to.have.count', expectedNumber: count }),
  toHaveAttribute: (name: string, value?: Text, options: Options = {}) =>
    typeof value === 'string' || value instanceof RegExp
      ? {
          expression: 'to.have.attribute.value',
          expressionArg: name,
          expectedText: [expected(value, { ignoreCase: options.ignoreCase })],
        }
      : { expression: 'to.have.attribute', expressionArg: name },
  toHaveCSS: (name: string, value: Text) => ({
    expression: 'to.have.css',
    expressionArg: name,
    expectedText: [expected(value)],
  }),
  toHaveJSProperty: (name: string, value: unknown) => ({
    expression: 'to.have.property',
    expressionArg: name,
    expectedValue: value,
  }),
};

const PAGE_MATCHERS: Record<string, Matcher> = {
  toHaveTitle: texts('to.have.title', 'to.have.title', words),
  toHaveURL: (url: Text) => ({
    expression: 'to.have.url',
    expectedText: [expected(url instanceof RegExp ? url : globToRegex(String(url)))],
  }),
};

/**
 * Whether two values have the same content.
 * @param a First value.
 * @param b Second value.
 */
function same(a: any, b: any): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (a instanceof Date || a instanceof RegExp) return String(a) === String(b);
  // Like in Playwright, a missing property equals one that is undefined.
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => same(a[key], b[key]));
}

const VALUE_MATCHERS: Record<string, (value: any, wanted: any) => boolean> = {
  toBe: Object.is,
  toEqual: same,
  toStrictEqual: same,
  toBeTruthy: (value) => !!value,
  toBeFalsy: (value) => !value,
  toBeNull: (value) => value === null,
  toBeUndefined: (value) => value === undefined,
  toBeDefined: (value) => value !== undefined,
  toBeNaN: (value) => Number.isNaN(value),
  toContain: (value, item) =>
    typeof value === 'string' ? value.includes(item) : [...value].includes(item),
  toContainEqual: (value, item) => [...value].some((v) => same(v, item)),
  toMatch: (value, pattern) =>
    pattern instanceof RegExp ? new RegExp(pattern).test(value) : String(value).includes(pattern),
  toMatchObject: (value, part) =>
    !!value && Object.keys(part).every((key) => same(value[key], part[key])),
  toHaveProperty: (value, path) =>
    String(path)
      .split('.')
      .every((key) => value != null && key in Object(value) && ((value = value[key]), true)),
  toHaveLength: (value, length) => value?.length === length,
  toBeGreaterThan: (value, limit) => value > limit,
  toBeGreaterThanOrEqual: (value, limit) => value >= limit,
  toBeLessThan: (value, limit) => value < limit,
  toBeLessThanOrEqual: (value, limit) => value <= limit,
};

type Assertions = Record<string, (...args: any[]) => any> & { not?: Assertions };

/**
 * Build the matchers of a subject, with `not` for their opposites.
 * @param names Matcher names.
 * @param make Makes one matcher.
 * @param others What to say about matchers that belong to another kind of subject.
 */
function assertions(
  names: string[],
  make: (name: string, isNot: boolean) => (...args: any[]) => any,
  others: string,
): Assertions {
  const all = [LOCATOR_MATCHERS, PAGE_MATCHERS, VALUE_MATCHERS].flatMap(Object.keys);
  const build = (isNot: boolean): Assertions =>
    Object.fromEntries(
      all.map((name) => [
        name,
        names.includes(name)
          ? make(name, isNot)
          : () => {
              throw new Error(`expect(…).${name} needs ${others}`);
            },
      ]),
    );
  return Object.assign(build(false), { not: build(true) }) as unknown as Assertions;
}

/**
 * Matchers for a value that is known already.
 * @param value The value.
 * @returns Matchers that throw when they do not hold.
 */
function expectValue(value: unknown): Assertions {
  const make = (name: string, isNot: boolean) => (wanted?: unknown) => {
    if (VALUE_MATCHERS[name](value, wanted) !== isNot) return;
    const argument = wanted === undefined ? '' : show(wanted);
    throw new Error(
      `expect(${show(value)?.slice(0, 1000)}).${isNot ? 'not.' : ''}${name}(${argument}) failed`,
    );
  };
  return assertions(Object.keys(VALUE_MATCHERS), make, 'a locator or page');
}

/** Pauses between the tries of `expect.poll`. */
const POLL_MS = [20, 50, 100, 250];

/**
 * Build the `expect` function.
 * @param subjectOf Recognizes locators and pages; returns undefined for ordinary values.
 * @param sleep Waits; rejects when the script is stopped.
 */
export function createExpect(
  subjectOf: (value: unknown) => Subject | undefined,
  sleep: (ms: number) => Promise<void>,
) {
  const expect = (value: unknown): Assertions => {
    const subject = subjectOf(value);
    if (!subject) return expectValue(value);
    const matchers = subject.kind === 'locator' ? LOCATOR_MATCHERS : PAGE_MATCHERS;
    const make =
      (name: string, isNot: boolean) =>
      (...args: any[]) => {
        const last = args.at(-1);
        const isOptions = last && Object.getPrototypeOf(last) === Object.prototype;
        const listed = args.filter((arg) => !(isOptions && arg === last)).map(show);
        const what = `expect(${subject.name}).${isNot ? 'not.' : ''}${name}(${listed.join(', ')})`;
        return subject.check(
          { ...matchers[name](...args), isNot },
          what,
          isOptions ? { timeout: last.timeout } : {},
        );
      };
    const others = subject.kind === 'locator' ? 'a page or a value' : 'a locator or a value';
    return assertions(Object.keys(matchers), make, others);
  };
  /**
   * Repeat a function until its result satisfies a value matcher.
   * @param fn Function to call; may be async.
   * @param options `timeout` in milliseconds, by default 5000.
   */
  expect.poll = (fn: () => unknown, options: Options = {}): Assertions => {
    const make =
      (name: string, isNot: boolean) =>
      async (...args: any[]) => {
        const deadline = Date.now() + (options.timeout ?? 5000);
        for (let i = 0; ; i += 1) {
          const matchers = expectValue(await fn());
          try {
            return (isNot ? matchers.not! : matchers)[name](...args);
          } catch (error) {
            if (Date.now() >= deadline) throw error;
          }
          await sleep(POLL_MS[i] ?? 500);
        }
      };
    return assertions(Object.keys(VALUE_MATCHERS), make, 'a locator or page');
  };
  return expect;
}
