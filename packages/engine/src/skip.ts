/**
 * Decides what a snapshot need not look at. Pages with long tables or lists have tens of thousands
 * of elements, and working out the role, name and state of each takes most of a second. Of a long
 * list only the first items are shown anyway, and of a search only what matches.
 */
import { MAX_RUN, RUN_SAMPLE, skippedText } from './runs';

/** Text to put in place of a node that is skipped, or undefined when it has to be looked at. */
export type Skip = (node: Node) => string | undefined;

/** Stands for nodes without any text of their own; keeps the texts around them apart. */
const NOTHING = ' ';

/** Items that stay visible in a long list, because they say what the page is about right now. */
const MARKED = '[aria-selected=true],[aria-checked=true],:checked';

/** Elements that count as items although they are laid out like text. */
const INLINE_ITEMS = 'a,button,[role],[onclick]';

/** Whether an element takes part in the layout. What is inside one that does not is never shown. */
const isRendered = (element: Element) => getComputedStyle(element).display !== 'none';

/**
 * Find the long runs of similar items among the children of an element.
 * @param parent Element or shadow root.
 * @returns Runs of more than `MAX_RUN` rendered elements of the same kind, without texts between
 *   them. Words that are elements of their own are text, not items.
 */
function longRuns(parent: ParentNode & Node): Element[][] {
  const runs: Element[][] = [];
  let run: Element[] = [];
  let kind = '';
  const end = () => {
    if (run.length > MAX_RUN) runs.push(run);
    run = [];
  };
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node instanceof Text && node.data.trim()) end();
    if (!(node instanceof Element)) continue;
    const { display } = getComputedStyle(node);
    if (display === 'none') continue;
    const isItem = node.nodeName !== 'BR' && (display !== 'inline' || node.matches(INLINE_ITEMS));
    const own = `${node.nodeName} ${node.getAttribute('role') ?? ''}`;
    if (!isItem || own !== kind) end();
    kind = own;
    if (isItem) run.push(node);
  }
  end();
  return runs;
}

/**
 * Make a skip function that leaves out what is not rendered, and items of long runs.
 * @param plan Says for the items of a long run which of them to replace, and with what text.
 */
function skipItems(plan: (run: Element[]) => Map<Node, string>): Skip {
  const plans = new Map<Node, Map<Node, string>>();
  return (node) => {
    if (!(node instanceof Element)) return undefined;
    if (!isRendered(node)) return NOTHING;
    const parent = node.parentNode as (ParentNode & Node) | null;
    if (!parent) return undefined;
    let skipped = plans.get(parent);
    if (!skipped) {
      // Counting children means going through them, so it is done once for each parent.
      const runs = parent.childElementCount > MAX_RUN ? longRuns(parent) : [];
      skipped = new Map(runs.flatMap((run) => [...plan(run)]));
      plans.set(parent, skipped);
    }
    return skipped.get(node);
  };
}

/** Skip all but the first and the marked items of long lists, and say how many there were. */
export function skipRepeated(): Skip {
  return skipItems((run) => {
    const rest = run.slice(RUN_SAMPLE);
    const marked = new Set(
      rest
        .filter((item) => item.matches(MARKED) || item === document.activeElement)
        .slice(0, RUN_SAMPLE),
    );
    const skipped = rest.filter((item) => !marked.has(item));
    const plan = new Map<Node, string>(skipped.map((item) => [item, '']));
    if (skipped.length) plan.set(skipped.at(-1)!, skippedText(skipped.length));
    return plan;
  });
}

/** Skip the items of long lists that are out of sight. */
export function skipOutside(): Skip {
  return skipItems((run) => {
    const outside = run.filter((item) => {
      const { top, right, bottom, left } = item.getBoundingClientRect();
      return bottom <= 0 || right <= 0 || top >= innerHeight || left >= innerWidth;
    });
    return new Map(outside.map((item) => [item, NOTHING]));
  });
}

/** Words that snapshots contain besides the texts of the page. */
const SNAPSHOT_WORDS =
  'alertdialog application article banner blockquote button caption cell checkbox code columnheader combobox complementary contentinfo definition deletion directory document emphasis feed figure form generic gridcell group heading iframe img insertion link listbox listitem log main mark marquee math menubar menuitemcheckbox menuitemradio meter navigation none note option paragraph presentation progressbar radiogroup region rowgroup rowheader scrollbar searchbox separator slider spinbutton status strong subscript superscript switch table tablist tabpanel term text textbox time timer toolbar tooltip treegrid treeitem ref level checked mixed disabled expanded active invalid grammar spelling pressed required selected cursor pointer url placeholder hidden true false';

const withoutSpaces = (text: string) => text.toLowerCase().replace(/\s+/g, '');

/**
 * Take a search apart when it asks only for texts of the page, such as `Order 42|Total`.
 * @param search Regular expression source, compared without case.
 * @returns Its alternatives without spaces; undefined when it may match something else, too.
 */
export function plainTexts(search: string): string[] | undefined {
  const texts = search.split('|');
  const isPlain = (text: string) =>
    /^[\p{L}\p{N}_ ]+$/u.test(text) &&
    text.trim().length > 1 &&
    !SNAPSHOT_WORDS.includes(text.toLowerCase().trim()) &&
    // Looks like a ref.
    !/^\s*(?:f\d+)?e\d*\s*$/i.test(text);
  return texts.every(isPlain) ? texts.map(withoutSpaces) : undefined;
}

/** Attributes whose text a snapshot can show. */
const TEXT_ATTRIBUTES = ['aria-label', 'title', 'alt', 'placeholder', 'href'];

/**
 * Whether a snapshot of an element can contain one of some texts. Errs on the side of yes.
 * @param item Element.
 * @param texts Texts without spaces, in lower case.
 */
function mayContain(item: Element, texts: string[]): boolean {
  const has = (text: string | null) => {
    if (!text) return false;
    const plain = withoutSpaces(text);
    return texts.some((wanted) => plain.includes(wanted));
  };
  if (has(item.textContent)) return true;
  for (const element of [item, ...item.getElementsByTagName('*')]) {
    // These show texts from elsewhere.
    if (element.shadowRoot || element.nodeName === 'SLOT' || /^I?FRAME$/.test(element.nodeName))
      return true;
    if (element.hasAttribute('aria-labelledby') || element.hasAttribute('aria-owns')) return true;
    if (TEXT_ATTRIBUTES.some((name) => has(element.getAttribute(name)))) return true;
    if ('labels' in element && 'value' in element) {
      const { labels, value } = element as HTMLInputElement;
      if (has(String(value)) || [...(labels ?? [])].some((label) => has(label.textContent)))
        return true;
    }
  }
  return false;
}

/**
 * Skip the items of long lists that cannot match a search. Text that only a stylesheet adds is not
 * seen, so a search without a result should be repeated without this.
 * @param search Regular expression source.
 * @param exact Leave out only what is not rendered.
 * @returns The skip function; it leaves out nothing but what is not rendered when the search is not
 *   just for texts.
 */
export function skipUnmatched(search: string, exact = false): Skip {
  const texts = exact ? undefined : plainTexts(search);
  return skipItems((run) => {
    const unmatched = texts ? run.filter((item) => !mayContain(item, texts)) : [];
    return new Map(unmatched.map((item) => [item, NOTHING]));
  });
}
