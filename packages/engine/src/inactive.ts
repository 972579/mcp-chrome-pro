/**
 * Declarations that are valid and win, and still do nothing, such as a width on inline text. Chrome
 * DevTools knows most of these cases, and its rules are used here; a few common ones are added.
 */
import { cssRuleValidatorsMap } from '@devtools/CSSRuleValidator';
import { layoutParent } from './styles';

/** Computed values of an element. */
type Values = Pick<Map<string, string>, 'get'>;

/** What DevTools says about too few pages to be sure, or what needs data that is not here. */
const LEFT_OUT = new Set(['font-variation-settings', 'position-anchor']);
/** Inline elements with a size of their own. */
const REPLACED =
  /^(?:audio|canvas|embed|iframe|img|input|object|video|button|select|textarea|svg)$/;

const isContainer = (values: Values | undefined) =>
  /^(?:inline-)?(?:flex|grid)/.test(values?.get('display') ?? '');

/**
 * Cases that DevTools does not know. Each says why the property has no effect, or nothing.
 */
const MORE: Record<string, (own: Values, parent: Values | undefined, name: string) => string> = {
  'align-items': (own) =>
    isContainer(own)
      ? ''
      : `it needs display: flex or grid, and this element has display: ${own.get('display')}`,
  'align-self': (own, parent) =>
    !parent || isContainer(parent) || /absolute|fixed/.test(own.get('position') ?? '')
      ? ''
      : `it needs a parent with display: flex or grid, and the parent has display: ${parent.get('display')}`,
  'margin-top': (own, _parent, name) =>
    own.get('display') === 'inline' && !REPLACED.test(name)
      ? 'display: inline has no margins above and below. Try display: inline-block'
      : '',
  'text-overflow': (own) =>
    own.get('overflow-x') === 'visible'
      ? 'it needs overflow: hidden'
      : own.get('text-wrap-mode') === 'wrap' && own.get('-webkit-line-clamp') === 'none'
        ? 'the text wraps. Try white-space: nowrap'
        : '',
  'vertical-align': (own, parent) =>
    isContainer(parent) || !/^(?:inline|table-cell|ruby)/.test(own.get('display') ?? '')
      ? `it is for inline elements and table cells, and this element has display: ${own.get('display')}${isContainer(parent) ? ` in a ${parent!.get('display')} container` : ''}`
      : '',
};
MORE['margin-bottom'] = MORE['margin-top'];
MORE['justify-items'] = (own) =>
  /grid/.test(own.get('display') ?? '')
    ? ''
    : `it needs display: grid, and this element has display: ${own.get('display')}`;

/** Every property about which something can be said. */
const KNOWN = [
  ...new Set(
    [...cssRuleValidatorsMap.keys(), ...Object.keys(MORE)].filter((n) => !LEFT_OUT.has(n)),
  ),
];

/** Reads computed values the way DevTools does. */
const valuesOf = (element: Element): Values => {
  const style = getComputedStyle(element);
  return { get: (name) => style.getPropertyValue(name) || undefined };
};

/**
 * Say why properties would do nothing for an element as it is laid out now.
 * @param element Element that is on the page.
 * @returns A reason for each property that has no effect, whether or not somebody sets it.
 */
export function inactiveProperties(element: Element): Record<string, string> {
  const own = valuesOf(element);
  const above = layoutParent(element);
  const parent = above ? valuesOf(above) : undefined;
  const reasons: Record<string, string> = {};
  // Nothing of an element that is not shown has an effect, which its layout says already.
  if (own.get('display') === 'none') return reasons;
  for (const name of KNOWN) {
    const more = MORE[name]?.(own, parent, element.localName);
    if (more) reasons[name] = more;
    for (const validator of more === undefined ? cssRuleValidatorsMap.get(name)! : []) {
      const hint = validator.getHint(name, own, parent, element.localName);
      if (!hint) continue;
      const fix = hint.getPossibleFixMessage();
      reasons[name] = `${hint.getMessage()}${fix ? ` ${fix}` : ''}`.replace(/\.$/, '');
      break;
    }
  }
  return reasons;
}
