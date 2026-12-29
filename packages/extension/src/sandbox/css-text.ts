/** Turns styles given as an object into CSS. */

/** Properties whose numbers have no unit. */
const UNITLESS =
  /^(?:animation-iteration-count|aspect-ratio|column-count|fill-opacity|flex|flex-grow|flex-shrink|font-weight|grid-(?:row|column|area).*|line-(?:clamp|height)|opacity|order|orphans|scale|stroke-opacity|widows|z-index|zoom|--.*)$/;

/**
 * Write a style rule.
 * @param selector CSS selector.
 * @param styles Values by property, in the style of CSS or of JavaScript; numbers are pixels where
 *   the property takes a length.
 * @returns The rule on lines of its own; throws when there is nothing in it.
 */
export function styleRule(selector: string, styles: Record<string, unknown>): string {
  const lines = Object.entries(styles).map(([key, value]) => {
    const name = key.startsWith('--')
      ? key
      : key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
    const text = typeof value === 'number' && value && !UNITLESS.test(name) ? `${value}px` : value;
    return `  ${name}: ${text};`;
  });
  if (!lines.length) throw new Error('css.preview got no styles');
  return `${selector} {\n${lines.join('\n')}\n}`;
}
