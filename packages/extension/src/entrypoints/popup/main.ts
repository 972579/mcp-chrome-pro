/**
 * Popup: shows whether AI clients can connect, how to add the server to them, and what to do when
 * they cannot. Follows the connection for as long as it is open.
 */
import { isNewer, type UpdateInfo } from '@mcp-chrome-pro/protocol';
import type { LinkState } from '../../background/bridge-link';
import type { PopupRequest, PopupState } from '../../background/updater';
import { textsFor } from './texts';
import { updateViewOf, viewOf, type Snippet, type UpdateView, type View } from './view';

const POLL_MS = 500;
/** How long a copy button shows that it worked. */
const COPIED_MS = 1500;
/** How long the reconnect button stays busy; an attempt that fails does so much sooner. */
const RECONNECT_MS = 1500;
/** Key that remembers the client the user chose last. */
const CLIENT_KEY = 'client';
/** Key that keeps the result of the last check for updates. */
const UPDATE_KEY = 'update';
/** How long that result counts before opening the popup asks npm again. */
const CHECK_AGAIN_MS = 24 * 60 * 60 * 1000;

const texts = textsFor(chrome.i18n.getUILanguage());
const own = chrome.runtime.getManifest().version;
const byId = (id: string) => document.getElementById(id)!;
/** Ask the background worker for something; the answer is always the current state. */
const ask = (request: PopupRequest): Promise<PopupState> => chrome.runtime.sendMessage(request);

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
    className: 'primary reconnect',
    textContent: texts.reconnect,
  });
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = texts.reconnecting;
    await ask('reconnect');
    setTimeout(() => {
      button.disabled = false;
      button.textContent = texts.reconnect;
    }, RECONNECT_MS);
  });
  return button;
}

/**
 * Create the list of things the user can do, each with something to copy.
 * @param steps What to show; several steps get numbers.
 */
function stepList(steps: Snippet[]): HTMLElement {
  const items = steps.map(({ label, code }, i) => {
    const title = steps.length > 1 ? `${i + 1}. ${label}` : label;
    return create('li', {}, create('h2', { textContent: title }), snippetBox(code));
  });
  return create('ol', { className: 'steps' }, ...items);
}

/**
 * Create a part of the popup that can be folded. Of all such parts only one is open at a time, which
 * Chrome sees to because they have the same name. A popup cannot be higher than 600 px.
 * @param title What is always shown.
 * @param isOpen Whether the rest is shown at first.
 * @param content The rest.
 * @returns The part, not yet in the page.
 */
function foldable(title: string, isOpen: boolean, ...content: HTMLElement[]): HTMLDetailsElement {
  const summary = create('summary', { textContent: title });
  return create('details', { name: 'part', open: isOpen }, summary, ...content);
}

/**
 * Find out whether the user sees what is in a foldable part.
 * @param id Element that contains the part.
 * @returns Undefined when there is no such part now.
 */
const isOpen = (id: string): boolean | undefined => byId(id).querySelector('details')?.open;

/**
 * Replace the popup's content.
 * @param view What to show.
 * @param state State the view was made from, for the version numbers.
 * @param folds Whether the settings for clients are folded, to leave the space to an update. They
 *   stay open when the user has opened them.
 */
function render(view: View, { status }: LinkState, folds: boolean): void {
  document.body.dataset.tone = view.tone;
  byId('status').textContent = view.title;
  const content: HTMLElement[] = [create('p', { className: 'text', textContent: view.text })];
  const settings: HTMLElement[] = [];
  if (view.address) {
    settings.push(create('h2', { textContent: texts.address }), snippetBox(view.address));
  }
  if (view.clients) {
    settings.push(create('h2', { textContent: texts.addTo }), clientTabs(view.clients));
  }
  if (folds) content.push(foldable(texts.connectClient, isOpen('content') ?? false, ...settings));
  else content.push(...settings);
  if (view.steps) content.push(stepList(view.steps));
  if (view.detail) content.push(create('p', { className: 'detail', textContent: view.detail }));
  if (view.canReconnect) content.push(reconnectButton());
  byId('content').replaceChildren(...content);
  const versions = [`${texts.extension} ${own}`];
  if (status) versions.push(`${texts.bridge} ${status.version}`);
  byId('versions').textContent = versions.join(' · ');
}

/** Whether the user pressed the button for a check since the popup opened. */
let asked = false;
/** Whether the user pressed the button for an update since the popup opened. */
let pressed = false;
/** Whether opening the popup had its chance to start the daily check. */
let checkedToday = false;

/**
 * Read the result of the last check, which outlives the background worker.
 * @returns The result while it still counts, otherwise undefined.
 */
function rememberedUpdate(): UpdateInfo | undefined {
  try {
    const { at, info } = JSON.parse(localStorage.getItem(UPDATE_KEY) ?? '');
    return Date.now() - at < CHECK_AGAIN_MS ? info : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Replace the part about updates, and hide it when there is nothing to say.
 * @param view What to show.
 * @param info Version that the button installs.
 * @param checking Whether a check is under way. Nothing can be installed until it is done, so the
 *   button cannot be pressed.
 * @param folds Whether everything but the first sentence and the button can be folded. It is at first
 *   when the user looks at the settings for clients.
 */
function renderUpdate(
  view: UpdateView | undefined,
  info: UpdateInfo | undefined,
  checking: boolean,
  folds: boolean,
): void {
  const content: HTMLElement[] = [];
  const more: HTMLElement[] = [];
  if (view?.notes?.length) {
    const lines = view.notes.map((note) => create('li', { textContent: note }));
    more.push(create('ul', { className: 'notes' }, ...lines));
  }
  if (view?.detail) more.push(create('p', { className: 'detail', textContent: view.detail }));
  if (view?.steps) more.push(stepList(view.steps));
  if (view && folds && more.length) {
    content.push(foldable(view.text, isOpen('update') ?? !isOpen('content'), ...more));
  } else if (view) content.push(create('p', { textContent: view.text }), ...more);
  if (view?.button && info) {
    const { label, force } = view.button;
    const button = create('button', { type: 'button', className: 'primary', textContent: label });
    button.disabled = checking;
    button.addEventListener('click', async () => {
      button.disabled = true;
      pressed = true;
      await ask({ install: info, force });
      await refresh();
    });
    content.push(button);
  }
  byId('update').hidden = !content.length;
  byId('update').replaceChildren(...content);
}

/**
 * Show the button for a check next to the versions, or what became of the check.
 * @param state State from the background worker.
 */
function renderCheck({ connected, status, update }: PopupState): void {
  const button = byId('check-update') as HTMLButtonElement;
  button.hidden = !connected || update.phase === 'installing';
  button.disabled = update.phase === 'checking';
  const current = update.info && status && !isNewer(update.info.latest, status.version);
  button.textContent = button.disabled
    ? texts.checking
    : asked && current
      ? texts.upToDate
      : texts.checkUpdate;
}

/** What each part of the popup was last made from. */
const shown: Record<string, string> = {};

/**
 * Whether a part of the popup has to be made anew. An unchanged one is left alone, so the focus
 * and a copy button's feedback survive.
 * @param part Name of the part.
 * @param from Everything it is made from.
 */
function hasChanged(part: string, from: unknown): boolean {
  const next = JSON.stringify(from);
  if (shown[part] === next) return false;
  shown[part] = next;
  return true;
}

/**
 * Ask for the current state and show what changed. The first time the bridge is connected, this
 * also starts the check for updates, unless there was one in the last 24 hours.
 */
async function refresh(): Promise<void> {
  const { update, ...link } = await ask('link-state');
  if (update.info && update.checkedAt)
    localStorage.setItem(UPDATE_KEY, JSON.stringify({ at: update.checkedAt, info: update.info }));
  const info = update.info ?? rememberedUpdate();
  // The number of running scripts belongs to a click; for an earlier one it is out of date.
  const running = pressed ? update.running : undefined;
  const state: PopupState = { ...link, update: { ...update, info, running } };
  const view = viewOf(link, texts);
  const updateView = updateViewOf(state, own, asked, texts);
  // Nobody who looks at an update needs the settings, and together they are too high for a popup.
  const folds = !!view.clients && !!updateView && !updateView.isMinor;
  if (hasChanged('link', [link, folds])) render(view, link, folds);
  if (hasChanged('update', [state, asked, folds])) {
    renderUpdate(updateView, info, update.phase === 'checking', folds);
    renderCheck(state);
  }
  if (!link.connected || checkedToday) return;
  checkedToday = true;
  if (!info) void ask('check-update');
}

byId('check-update').addEventListener('click', async () => {
  asked = true;
  // At once, not with the next look at the state: an update pressed in between would be ignored.
  const install = byId('update').querySelector<HTMLButtonElement>('button.primary');
  if (install) install.disabled = true;
  await ask('check-update');
  await refresh();
});

document.documentElement.lang = chrome.i18n.getUILanguage();
// The next automatic attempt can be half a minute away; someone who looks here wants it now.
void ask('reconnect');
void refresh();
setInterval(() => void refresh(), POLL_MS);
