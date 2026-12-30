/**
 * Decides what a snapshot need not look at. Pages with long tables or lists have tens of thousands
 * of elements, and working out the role, name and state of each takes most of a second. Of a long
 * list only the first items are shown anyway, and of a search only what matches.
 */
import { generatedText, type Generated } from './generated';
import { MAX_RUN, RUN_SAMPLE, skippedText } from './runs';

/** Text to put in place of a node that is skipped, or undefined when it has to be looked at. */
export type Skip = (node: Node) => string | undefined;

/** Stands for nodes without any text of their own; keeps the texts around them apart. */
const NOTHING = ' ';

/** Items that stay visible in a long list, because they say what the page is about right now. */
const MARKED = '[aria-selected=true],[aria-checked=true],:checked';
/** The same inside of an item. Every list to choose from has a chosen option, so those do not count. */
const MARKED_INSIDE = '[aria-selected=true],[aria-checked=true],input:checked';

/** Elements that count as items although they are laid out like text. */
const INLINE_ITEMS = 'a,button,[role],[onclick]';

/** What a page is operated by, or divided with. */
const NOTABLE = new Set(
  'a button input select textarea summary iframe frame form table h1 h2 h3 h4 h5 h6'.split(' '),
);

/** Items that are shown for each kind of notable element that the first items do not have. */
const NEW_KIND_SAMPLE = 5;

/**
 * Items at the end of a form that are always shown. What sends it is often a button like those next
 * to the fields, so that nothing but its place tells that it is another one.
 */
const FORM_END = 3;
/** Kinds of elements that a form is filled in with. */
const FIELDS = ['textbox', 'searchbox', 'spinbutton', 'select', 'textarea'];

/**
 * Items at the start and at the end of a list among which others than the first are looked for.
 * Lists that are longer hold data, whose rows are alike, and looking at thousands takes long.
 */
const LOOK_AT_START = 200;
const LOOK_AT_END = 100;

/**
 * What kind of element something is, as far as that shows without working out its role.
 * @param element Element.
 * @returns Its role attribute or its name; for inputs what they are used for, because a list of
 *   text fields may end with a button that is an input, too.
 */
function kindOf(element: Element): string {
  const role = element.getAttribute('role');
  if (role) return role;
  if (!(element instanceof HTMLInputElement)) return element.localName;
  const { type } = element;
  if (/^(?:button|submit|reset|image)$/.test(type)) return 'button';
  if (/^(?:checkbox|radio|range|file|color)$/.test(type)) return type;
  return { number: 'spinbutton', search: 'searchbox' }[type] ?? 'textbox';
}

/** Whether an element is worth being seen even late in a list. Components may be anything. */
const isNotable = (element: Element) =>
  NOTABLE.has(element.localName) ||
  element.localName.includes('-') ||
  element.hasAttribute('role') ||
  element.hasAttribute('contenteditable');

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
    const own = `${node.nodeName} ${kindOf(node)}`;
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

/**
 * Find the items that something chosen is in, such as the rows whose box is checked.
 * @param run Items of a long list.
 * @returns The items; none when there are many, because then it is nothing special.
 */
function markedInside(run: Element[]): Element[] {
  const parent = run[0].parentNode!;
  const items = new Set<Node>();
  for (const element of parent.querySelectorAll(MARKED_INSIDE)) {
    let item: Node = element;
    while (item.parentNode !== parent) item = item.parentNode!;
    items.add(item);
  }
  return items.size > RUN_SAMPLE ? [] : run.filter((item) => items.has(item));
}

/**
 * Find the last items of a form.
 * @param run Items of a long list.
 * @returns None when the list is not the end of a form.
 */
function endOfForm(run: Element[]): Element[] {
  let next = run.at(-1)!.nextElementSibling;
  while (next && !isRendered(next)) next = next.nextElementSibling;
  if (next) return [];
  const isField = (element: Element) => FIELDS.includes(kindOf(element));
  const isForm =
    !!run[0].closest('form,[role=form]') ||
    isField(run[0]) ||
    [...run[0].querySelectorAll('input,select,textarea,[role]')].some(isField);
  return isForm ? run.slice(-FORM_END) : [];
}

/**
 * Find items that are not like the first ones: the row with the button that sends a long form, or
 * a heading between many paragraphs.
 * @param run Items of a long list.
 * @returns For each kind of notable element that is not in the first items, the first few with it.
 */
function unlikeFirst(run: Element[]): Element[] {
  /** How often each kind has been seen. */
  const seen = new Map<string, number>();
  /** Kinds in the present item that have not been seen often. */
  const scarce = new Set<string>();
  const look = (element: Element) => {
    const kind = kindOf(element);
    if ((seen.get(kind) ?? 0) < NEW_KIND_SAMPLE) scarce.add(kind);
  };
  const lookInside = (element: Element) => {
    for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
      if (isNotable(child)) look(child);
      lookInside(child);
    }
  };
  return run.filter((item, i) => {
    if (i >= LOOK_AT_START && i < run.length - LOOK_AT_END) return false;
    scarce.clear();
    look(item);
    lookInside(item);
    const isFirst = i < RUN_SAMPLE;
    for (const kind of scarce)
      seen.set(kind, isFirst ? NEW_KIND_SAMPLE : (seen.get(kind) ?? 0) + 1);
    return !isFirst && scarce.size > 0;
  });
}

/**
 * Skip all but the first items of long lists, and say how many there were. Marked ones stay, those
 * that are not like the first ones, and the end of a form.
 */
export function skipRepeated(): Skip {
  return skipItems((run) => {
    const rest = run.slice(RUN_SAMPLE);
    const shown = new Set([
      ...rest
        .filter((item) => item.matches(MARKED) || item === document.activeElement)
        .slice(0, RUN_SAMPLE),
      ...markedInside(run),
      ...unlikeFirst(run),
      ...endOfForm(run),
    ]);
    const skipped = rest.filter((item) => !shown.has(item));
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

/** Prepare texts for a comparison. Icons are characters without a meaning, and snapshots drop them. */
const withoutSpaces = (text: string) => text.toLowerCase().replace(/[\s\uE000-\uF8FF]+/g, '');

/**
 * Take a search apart when it asks only for texts of the page, such as `Order 42|Total`.
 * @param search Regular expression source, compared without case.
 * @returns The words of each alternative; undefined when it may match something else, too.
 */
export function plainTexts(search: string): string[][] | undefined {
  const texts = search.split('|');
  const isPlain = (text: string) =>
    /^[\p{L}\p{N}_ ]+$/u.test(text) &&
    text.trim().length > 1 &&
    !SNAPSHOT_WORDS.includes(text.toLowerCase().trim()) &&
    // Looks like a ref.
    !/^\s*(?:f\d+)?e\d*\s*$/i.test(text);
  return texts.every(isPlain)
    ? texts.map((text) => text.toLowerCase().trim().split(/\s+/))
    : undefined;
}

/** Attributes whose text a snapshot can show. */
const TEXT_ATTRIBUTES = [
  'aria-label',
  'aria-valuetext',
  'aria-valuenow',
  'title',
  'alt',
  'placeholder',
  'href',
];

/** Names of inputs without one of their own, by type. */
const DEFAULT_NAMES: Record<string, string> = {
  submit: 'submit',
  reset: 'reset',
  image: 'submit',
  file: 'choose file',
};

/**
 * Finds elements that make a name differ from the text in the page. Pictures are not among them:
 * snapshots show them on their own.
 */
const RENAMING = '[aria-label],[title],[aria-hidden=true]';

/**
 * Whether an element is one that `RENAMING` is about. A title is only a hint where there is a text,
 * as in most tables that have them.
 */
const isRenaming = (element: Element): boolean =>
  element.hasAttribute('aria-label') ||
  element.getAttribute('aria-hidden') === 'true' ||
  (element.hasAttribute('title') && (!!element.firstElementChild || !element.textContent?.trim()));

/**
 * Put the texts of an element together in the order in which names are made of them: with what
 * stylesheets add, with labels in the place of what they are for, and without what is hidden from
 * names. `<i aria-label="Print"></i>order` is "Printorder", which is nowhere in the page.
 * @param node Element or text.
 * @param generated Reads what stylesheets add, if they do.
 * @param add Gets the texts that are left out, because they can be shown on their own.
 * @returns The text.
 */
function shownText(
  node: Node,
  generated: Generated | undefined,
  add: (text: string) => void,
): string {
  if (!(node instanceof Element)) return node instanceof Text ? node.data : '';
  // Most of a long table is like this, and going through all of it takes a while.
  const isPlain = !generated && !node.hasAttributes() && !node.querySelector(RENAMING);
  if (isPlain) return node.textContent ?? '';
  const { before, after } = generated?.(node) ?? { before: '', after: '' };
  const inside = [...node.childNodes].map((child) => shownText(child, generated, add)).join('');
  const content = before + inside + after;
  const label = node.getAttribute('aria-label')?.trim();
  const isHidden = node.getAttribute('aria-hidden') === 'true';
  if (!label && !isHidden) return content.trim() ? content : (node.getAttribute('title') ?? '');
  add(content);
  return isHidden ? '' : label!;
}

/**
 * Whether a snapshot of an element can contain one of some texts. Errs on the side of yes: a name
 * can be put together from several places, so it is enough that the words are anywhere in there. In
 * languages without spaces a word itself can be put together like that, see `shownText`.
 * @param item Element.
 * @param texts Words of each text, in lower case.
 * @param generated Reads what stylesheets add, if they do.
 * @param isRenamed Whether there is anything in the list that `RENAMING` finds.
 */
function mayContain(
  item: Element,
  texts: string[][],
  generated: Generated | undefined,
  isRenamed: boolean,
): boolean {
  let all = withoutSpaces(item.textContent ?? '');
  const isIn = () => texts.some((words) => words.every((word) => all.includes(word)));
  if (isIn()) return true;
  const { length } = all;
  const add = (text?: string | null) => {
    if (text) all += `\n${withoutSpaces(text)}`;
  };
  let isStyled = false;
  let hasOtherNames = false;
  for (const element of [item, ...item.getElementsByTagName('*')]) {
    // These show texts from elsewhere.
    if (element.shadowRoot || element.nodeName === 'SLOT' || /^I?FRAME$/.test(element.nodeName))
      return true;
    // Most elements in long tables have none, which is a lot faster to find out.
    if (element.hasAttributes()) {
      if (element.hasAttribute('aria-labelledby') || element.hasAttribute('aria-owns')) return true;
      if (isRenamed && !hasOtherNames && element !== item) hasOtherNames = isRenaming(element);
      for (const name of TEXT_ATTRIBUTES) add(element.getAttribute(name));
    }
    if ('labels' in element && 'value' in element) {
      const { labels, value, type } = element as HTMLInputElement;
      add(String(value));
      add(DEFAULT_NAMES[type]);
      labels?.forEach((label) => add(label.textContent));
    }
    if (generated?.(element)) isStyled = true;
  }
  if (all.length > length && isIn()) return true;
  if (!isStyled && !hasOtherNames) return false;
  add(shownText(item, generated, add));
  return isIn();
}

/**
 * Skip the items of long lists that cannot match a search. There may be ways to name an element that
 * are not looked at here, so a search without a result should be repeated without this.
 * @param search Regular expression source.
 * @param exact Leave out only what is not rendered.
 * @returns The skip function; it leaves out nothing but what is not rendered when the search is not
 *   just for texts.
 */
export function skipUnmatched(search: string, exact = false): Skip {
  const texts = exact ? undefined : plainTexts(search);
  return skipItems((run) => {
    if (!texts) return new Map();
    const generated = generatedText(run[0].getRootNode());
    // Asking each item takes a while in long tables, and many have nothing of the kind.
    const isRenamed = !!run[0].parentNode!.querySelector(RENAMING);
    const unmatched = run.filter((item) => !mayContain(item, texts, generated, isRenamed));
    return new Map(unmatched.map((item) => [item, NOTHING]));
  });
}
