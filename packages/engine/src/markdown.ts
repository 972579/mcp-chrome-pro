/** Turns the main content of a page into Markdown, for reading an article instead of operating it. */

/** Parts of a page that are not its content. */
const NOISE =
  'nav,aside,footer,script,style,noscript,template,svg,canvas,iframe,button,input,select,textarea,dialog,[role=navigation],[role=complementary],[role=contentinfo],[role=banner],[role=search],[role=dialog],[role=alertdialog],[role=menu],[aria-hidden=true]';
const MAIN = 'main,[role=main]';
/** Share of the text that a part must contain to stand for the whole. */
const MOST = 0.6;
/** Text shorter than this is no article, however large its share. */
const MIN_ARTICLE_CHARS = 200;

export interface MarkdownOptions {
  /** Keep the addresses of links; without it only their text stays. */
  links?: boolean;
}

/**
 * Amount of running text in an element. Links count little, because menus consist of them.
 * @param element Element to measure.
 */
function textLength(element: Element): number {
  const length = (e: Element) => (e.textContent ?? '').replace(/\s+/g, ' ').length;
  let links = 0;
  element.querySelectorAll('a').forEach((a) => (links += length(a)));
  let hidden = 0;
  element.querySelectorAll('script,style,noscript,template').forEach((e) => (hidden += length(e)));
  return length(element) - hidden - links * 0.8;
}

/**
 * Find the element that holds the content: what the page marks as such, or the smallest element
 * with most of the text.
 * @returns The element; the body when no part stands out.
 */
export function findContent(): Element {
  const body = document.body ?? document.documentElement;
  const largest = (elements: Iterable<Element>) =>
    [...elements]
      .map((element) => ({ element, size: textLength(element) }))
      .sort((a, b) => b.size - a.size)[0];
  const main = largest(document.querySelectorAll(MAIN));
  let root = main && main.size >= MIN_ARTICLE_CHARS ? main.element : body;
  const article = largest(root.querySelectorAll('article'));
  // A list of articles has no main one, so all of them are the content.
  if (article && article.size >= Math.max(MIN_ARTICLE_CHARS, textLength(root) * MOST))
    return article.element;
  for (;;) {
    const child = largest([...root.children].filter((e) => !e.matches(NOISE)));
    if (!child || child.size < Math.max(MIN_ARTICLE_CHARS, textLength(root) * MOST)) return root;
    // Do not go into a single paragraph, list or table; their siblings belong to the text.
    if (!/^(?:DIV|SECTION|MAIN|ARTICLE|CENTER|TD|TR|TBODY|TABLE)$/.test(child.element.tagName))
      return root;
    if (/^T/.test(child.element.tagName) && child.element.querySelector('th')) return root;
    root = child.element;
  }
}

/** Join pieces of a line without doubling spaces. */
const squeeze = (text: string) => text.replace(/[ \t\n\r\f]+/g, ' ');

/** Writes an element's subtree as Markdown. */
class Writer {
  constructor(private readonly options: MarkdownOptions) {}

  /**
   * Whether an element is left out.
   * @param element Element below the root.
   */
  private skips(element: Element): boolean {
    if (element.matches(NOISE)) return true;
    const style = getComputedStyle(element);
    return style.display === 'none' || style.visibility === 'hidden';
  }

  /**
   * Text of a node and its children within one paragraph.
   * @param node Node to write.
   */
  private inline(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) return squeeze(node.textContent ?? '');
    if (!(node instanceof Element) || this.skips(node)) return '';
    const inner = () =>
      this.children(node)
        .map((child) => this.inline(child))
        .join('');
    const wrap = (mark: string) => {
      const text = inner();
      const trimmed = text.trim();
      // Marks must touch the text; the spaces go outside.
      return trimmed ? text.replace(trimmed, () => mark + trimmed + mark) : text;
    };
    switch (node.tagName) {
      case 'BR':
        return '\n';
      case 'STRONG':
      case 'B':
        return wrap('**');
      case 'EM':
      case 'I':
        return wrap('_');
      case 'CODE':
      case 'KBD':
      case 'SAMP':
        return wrap('`');
      case 'IMG': {
        const alt = squeeze(node.getAttribute('alt') ?? '').trim();
        return alt ? `![${alt}]` : '';
      }
      case 'A': {
        const text = inner().trim();
        const { href } = node as HTMLAnchorElement;
        return this.options.links && text && /^https?:/.test(href) ? `[${text}](${href})` : inner();
      }
      default:
        return inner();
    }
  }

  /**
   * Children of an element as they are shown, open shadow roots and slots included.
   * @param element Parent element.
   */
  private children(element: Element): Node[] {
    if (element instanceof HTMLSlotElement) {
      const assigned = element.assignedNodes({ flatten: true });
      if (assigned.length) return assigned;
    }
    return [...(element.shadowRoot ?? element).childNodes];
  }

  /**
   * Whether an element starts a new paragraph.
   * @param node Node to check.
   */
  private isBlock(node: Node): node is Element {
    if (!(node instanceof Element)) return false;
    if (/^(?:P|DIV|H[1-6]|UL|OL|LI|PRE|TABLE|BLOCKQUOTE|HR|DL|DT|DD|FIGURE)$/.test(node.tagName))
      return true;
    const { display } = getComputedStyle(node);
    if (display === 'contents') return this.children(node).some((child) => this.isBlock(child));
    return !/^(?:inline|none|ruby)/.test(display);
  }

  /**
   * Rows of a table.
   * @param table Table element.
   */
  private table(table: HTMLTableElement): string[] {
    const cell = (e: Element) =>
      this.blocks(e).join(' ').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
    const rows = [...table.rows].map((row) => [...row.cells].map(cell));
    const width = Math.max(0, ...rows.map((row) => row.length));
    // Tables with one column only place things on the page.
    if (width < 2)
      return [...table.rows].flatMap((row) => [...row.cells].flatMap((c) => this.blocks(c)));
    const line = (row: string[]) =>
      `| ${Array.from({ length: width }, (_, i) => row[i] ?? '').join(' | ')} |`;
    const [head, ...rest] = rows;
    return [[line(head), `|${' --- |'.repeat(width)}`, ...rest.map(line)].join('\n')];
  }

  /**
   * Items of a list.
   * @param list UL or OL element.
   */
  private list(list: Element): string[] {
    let number = Number(list.getAttribute('start') ?? 1);
    const items = [...list.children].filter((item) => !this.skips(item));
    const lines = items.flatMap((item) => {
      const [first, ...rest] = this.blocks(item);
      if (first === undefined) return [];
      const mark = list.tagName === 'OL' ? `${number++}. ` : '- ';
      const indent = ' '.repeat(mark.length);
      return [mark + [first, ...rest].join('\n').replace(/\n(?=.)/g, `\n${indent}`)];
    });
    return lines.length ? [lines.join('\n')] : [];
  }

  /**
   * Paragraphs of an element.
   * @param element Element to write.
   * @returns Markdown blocks, to be separated by empty lines.
   */
  blocks(element: Element): string[] {
    const result: string[] = [];
    let line = '';
    const flush = () => {
      const text = line.replace(/ *\n */g, '\n').trim();
      if (text) result.push(text);
      line = '';
    };
    for (const node of this.children(element)) {
      if (!this.isBlock(node)) {
        line += this.inline(node);
        continue;
      }
      if (this.skips(node)) continue;
      flush();
      result.push(...this.block(node));
    }
    flush();
    return result;
  }

  /**
   * One block element, with what its own tag means.
   * @param element Element that starts a new paragraph.
   * @returns Markdown blocks.
   */
  block(element: Element): string[] {
    const heading = /^H([1-6])$/.exec(element.tagName);
    if (heading) {
      const text = squeeze(this.inline(element)).trim();
      return text ? [`${'#'.repeat(Number(heading[1]))} ${text}`] : [];
    }
    switch (element.tagName) {
      case 'UL':
      case 'OL':
        return this.list(element);
      case 'TABLE':
        return this.table(element as HTMLTableElement);
      case 'HR':
        return ['---'];
      case 'PRE': {
        const text = (element as HTMLElement).innerText.replace(/\n+$/, '');
        const language = /\blang(?:uage)?-([\w+#-]+)/.exec(
          `${element.className} ${element.querySelector('code')?.className ?? ''}`,
        )?.[1];
        return text.trim() ? [`\`\`\`${language ?? ''}\n${text}\n\`\`\``] : [];
      }
      case 'BLOCKQUOTE':
        return this.blocks(element).length
          ? [this.blocks(element).join('\n\n').replace(/^/gm, '> ')]
          : [];
      default:
        return this.blocks(element);
    }
  }
}

/**
 * Write an element as Markdown.
 * @param root Element to write.
 * @param options What to include.
 * @returns Markdown text; empty when the element shows no text.
 */
export function toMarkdown(root: Element, options: MarkdownOptions = {}): string {
  return new Writer(options).block(root).join('\n\n');
}
