/**
 * Popup: shows whether AI clients can connect, how to add the server to them, and what to do when
 * they cannot. Follows the connection for as long as it is open.
 */
import type { LinkState } from '../../background/bridge-link';
import { textsFor } from './texts';
import { viewOf, type Snippet, type View } from './view';

const POLL_MS = 500;
/** How long a copy button shows that it worked. */
const COPIED_MS = 1500;
/** How long the reconnect button stays busy; an attempt that fails does so much sooner. */
const RECONNECT_MS = 1500;
/** Key that remembers the client the user chose last. */
const CLIENT_KEY = 'client';

const texts = textsFor(chrome.i18n.getUILanguage());
const byId = (id: string) => document.getElementById(id)!;

/**
 * Create an element.
 * @param tag Tag name.
 * @param props Properties to set, for example `className` or `textContent`.
 * @param children Nodes or texts to put inside.
 * @returns The new element, not yet in the page.
 */
function create<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children);
  return element;
}

/**
 * Create a drawing from the shapes in index.html.
 * @param name Id of the shape.
 */
function icon(name: 'copy' | 'check'): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${name}`);
  svg.append(use);
  return svg;
}

/**
 * Create a button that writes a text to the clipboard and shows for a moment that it did.
 * @param code Text to copy.
 * @returns The button.
 */
function copyButton(code: string): HTMLButtonElement {
  const button = create('button', { type: 'button', className: 'copy' }, icon('copy'));
  /** Show the button as done or as ready to copy. */
  const show = (done: boolean) => {
    button.classList.toggle('done', done);
    button.replaceChildren(icon(done ? 'check' : 'copy'));
    button.title = done ? texts.copied : texts.copy;
    button.setAttribute('aria-label', button.title);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  show(false);
  button.addEventListener('click', async () => {
    await navigator.clipboard.writeText(code);
    show(true);
    clearTimeout(timer);
    timer = setTimeout(() => show(false), COPIED_MS);
  });
  return button;
}

/**
 * Create a box with a text and its copy button. Each word gets an element of its own, so that long
 * text wraps between words and not at the hyphens of a name such as mcp-chrome-pro.
 * @param code Text to show and copy.
 * @returns The box, not yet in the page.
 */
function snippetBox(code: string): HTMLElement {
  const parts = code
    .split(/(\s+)/)
    .map((part) => (part.trim() ? create('span', { textContent: part }) : part));
  return create('div', { className: 'snippet' }, create('pre', {}, ...parts), copyButton(code));
}

/**
 * Create the tabs that show how to add the server to each client. Remembers the choice, and
 * supports the arrow keys like other tab lists.
 * @param clients One snippet per client.
 */
function clientTabs(clients: Snippet[]): HTMLElement {
  const list = create('div', { role: 'tablist', ariaLabel: texts.addTo });
  const page = create('div', { role: 'tabpanel', id: 'client' });
  const tabs = clients.map(({ label }) =>
    create('button', { type: 'button', role: 'tab', textContent: label }),
  );
  /** Select a tab, show its snippet and remember it. */
  const select = (index: number) => {
    tabs.forEach((tab, i) => {
      tab.ariaSelected = String(i === index);
      tab.tabIndex = i === index ? 0 : -1;
    });
    page.ariaLabel = clients[index].label;
    page.replaceChildren(snippetBox(clients[index].code));
    localStorage.setItem(CLIENT_KEY, String(index));
  };
  tabs.forEach((tab, index) => {
    tab.setAttribute('aria-controls', page.id);
    tab.addEventListener('click', () => select(index));
    tab.addEventListener('keydown', ({ key }) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[key];
      if (!step) return;
      const next = (index + step + tabs.length) % tabs.length;
      select(next);
      tabs[next].focus();
    });
  });
  list.append(...tabs);
  const remembered = Number(localStorage.getItem(CLIENT_KEY));
  select(clients[remembered] ? remembered : 0);
  return create('div', { className: 'window' }, list, page);
}

/**
 * Create the button that makes the background worker try again at once. When that fails the state
 * may not change at all, so the button becomes available again after a moment.
 */
function reconnectButton(): HTMLButtonElement {
  const button = create('button', {
    type: 'button',
    className: 'reconnect',
    textContent: texts.reconnect,
  });
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = texts.reconnecting;
    await chrome.runtime.sendMessage('reconnect');
    setTimeout(() => {
      button.disabled = false;
      button.textContent = texts.reconnect;
    }, RECONNECT_MS);
  });
  return button;
}

/**
 * Replace the popup's content.
 * @param view What to show.
 * @param state State the view was made from, for the version numbers.
 */
function render(view: View, { status }: LinkState): void {
  document.body.dataset.tone = view.tone;
  byId('status').textContent = view.title;
  const content: HTMLElement[] = [create('p', { className: 'text', textContent: view.text })];
  if (view.address) {
    content.push(create('h2', { textContent: texts.address }), snippetBox(view.address));
  }
  if (view.clients) {
    content.push(create('h2', { textContent: texts.addTo }), clientTabs(view.clients));
  }
  if (view.steps) {
    const numbered = view.steps.length > 1;
    const steps = view.steps.map(({ label, code }, i) =>
      create(
        'li',
        {},
        create('h2', { textContent: numbered ? `${i + 1}. ${label}` : label }),
        snippetBox(code),
      ),
    );
    content.push(create('ol', { className: 'steps' }, ...steps));
  }
  if (view.detail) content.push(create('p', { className: 'detail', textContent: view.detail }));
  if (view.canReconnect) content.push(reconnectButton());
  byId('content').replaceChildren(...content);
  const versions = [`${texts.extension} ${chrome.runtime.getManifest().version}`];
  if (status) versions.push(`${texts.bridge} ${status.version}`);
  byId('versions').textContent = versions.join(' · ');
}

let shown = '';

/**
 * Ask for the connection state and show it when it changed. An unchanged popup is left alone, so
 * the focus and a copy button's feedback survive.
 */
async function refresh(): Promise<void> {
  const state = (await chrome.runtime.sendMessage('link-state')) as LinkState;
  const next = JSON.stringify(state);
  if (next === shown) return;
  shown = next;
  render(viewOf(state, texts), state);
}

document.documentElement.lang = chrome.i18n.getUILanguage();
// The next automatic attempt can be half a minute away; someone who looks here wants it now.
void chrome.runtime.sendMessage('reconnect');
void refresh();
setInterval(() => void refresh(), POLL_MS);
