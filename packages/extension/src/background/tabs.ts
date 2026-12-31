/** Choosing which tab a call works on. */
import { untilAborted } from './clock';
import { refuseCancelled } from './debugger';
import { ToolError } from './errors';
import { mark, waitForNavigation } from './navigation';
import { refusePrivateUrl } from './private-pages';
import { endUses, isRunning, noteUse, whoUses } from './tab-use';

export type TabSpec = number | string | undefined;

/** How a tab is described to the sandbox. */
export interface PageInfo {
  id: number;
  url: string;
  title: string;
}

/**
 * Describe a tab for the sandbox.
 * @param tab Chrome tab.
 */
export function pageInfo(tab: chrome.tabs.Tab): PageInfo {
  return { id: tab.id!, url: tab.url || tab.pendingUrl || '', title: tab.title ?? '' };
}

/** The parts of a tab that matter for choosing one. */
export interface TabInfo {
  id?: number;
  url?: string;
  title?: string;
  active?: boolean;
  lastAccessed?: number;
}

/**
 * Parse an address the way people write it.
 * @param input Address, with or without a scheme.
 * @returns The parsed URL; throws a readable error for anything else, and for pages that scripts
 *   must not touch.
 */
export function parseUrl(input: string): URL {
  const text = input.trim();
  const local = /^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[\da-f:]+\])(:\d+)?([/?#]|$)/i.test(text);
  const hasScheme =
    /^[a-z][a-z\d+.-]*:/i.test(text) && !local && !/^[^/:]+:\d+([/?#]|$)/.test(text);
  let url: URL;
  try {
    url = new URL(hasScheme ? text : `${local ? 'http' : 'https'}://${text}`);
  } catch {
    throw new ToolError(`Not a valid URL: ${input}`);
  }
  refusePrivateUrl(url.href);
  return url;
}

/**
 * What makes an address a page of its own: site, path and, in apps that route with the fragment
 * (`#/orders`, `#!/orders`), the route. Query strings and plain anchors are not part of it.
 * @param url Parsed address.
 * @returns Key that is equal for addresses of the same page.
 */
export function pageKey(url: URL): string {
  const trim = (path: string) => path.replace(/\/+$/, '');
  const route = /^#!?(\/[^?]*)/.exec(url.hash)?.[1] ?? '';
  return `${url.origin}${trim(url.pathname)}#${trim(route)}`;
}

/**
 * Pick an open tab for a URL: the same address first, then the same page with another query or
 * anchor. Among equals the most recently used tab wins.
 * @param tabs Open tabs.
 * @param target Wanted address.
 * @returns The tab and whether its address already matches, or undefined.
 */
export function matchTab<T extends TabInfo>(
  tabs: T[],
  target: URL,
): { tab: T; exact: boolean } | undefined {
  const parsed = tabs.flatMap((tab) => {
    try {
      return tab.url ? [{ tab, url: new URL(tab.url) }] : [];
    } catch {
      return [];
    }
  });
  const recent = (a: { tab: T }, b: { tab: T }) =>
    (b.tab.lastAccessed ?? 0) - (a.tab.lastAccessed ?? 0);
  const samePage = parsed.filter(({ url }) => pageKey(url) === pageKey(target)).sort(recent);
  const exact = samePage.find(
    ({ url }) => url.search === target.search && url.hash === target.hash,
  );
  if (exact) return { tab: exact.tab, exact: true };
  return samePage[0] && { tab: samePage[0].tab, exact: false };
}

/**
 * Pick an open tab from a user's description.
 * @param tabs Open tabs.
 * @param text Part of a URL or title; case is ignored.
 * @param isTaken Tells which tabs another client is using. They are chosen only when no other tab
 *   matches.
 * @returns The match; throws when there is none or when it is ambiguous.
 */
export function findTab<T extends TabInfo>(
  tabs: T[],
  text: string,
  isTaken: (tab: T) => boolean = () => false,
): T {
  const needle = text.trim().toLowerCase();
  const all = tabs.filter(
    (tab) => tab.url?.toLowerCase().includes(needle) || tab.title?.toLowerCase().includes(needle),
  );
  const free = all.filter((tab) => !isTaken(tab));
  const matches = free.length ? free : all;
  if (matches.length === 1) return matches[0];
  const active = matches.find((tab) => tab.active);
  if (active) return active;
  if (!matches.length)
    throw new ToolError(`No open tab matches "${text}". Use the tabs tool to list them.`);
  const list = matches
    .slice(0, 5)
    .map((tab) => `${tab.id}: ${tab.title} (${tab.url})`)
    .join('\n');
  throw new ToolError(`"${text}" matches ${matches.length} tabs, pass an id:\n${list}`);
}

/**
 * Get a tab that must exist. A closed tab is an error; another tab is never used instead.
 * @param tabId Tab id.
 * @returns The tab.
 */
export async function requireTab(tabId: number): Promise<chrome.tabs.Tab & { id: number }> {
  try {
    return (await chrome.tabs.get(tabId)) as chrome.tabs.Tab & { id: number };
  } catch {
    throw new ToolError(`Tab ${tabId} is closed. Pass tab: "active", another tab id, or a url.`);
  }
}

/**
 * The tab the user is looking at.
 * @returns Active tab of the window used last.
 */
export async function activeTab(): Promise<chrome.tabs.Tab & { id: number }> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const fallback = tab ?? (await chrome.tabs.query({ active: true })).at(0);
  if (fallback?.id === undefined) throw new ToolError('No tab is open. Pass a url to open one.');
  return fallback as chrome.tabs.Tab & { id: number };
}

/** A tab on its way to an address, see `navigating`. */
interface Trip {
  tabId: number;
  since: number;
}

/** Tabs that are being created, by session and address. */
const opening = new Map<string, Promise<Trip>>();
/**
 * Tabs that we are bringing to an address, new ones included, and the position in the event order
 * before that, which `waitForNavigation` needs.
 */
const navigating = new Map<number, { href: string; since: number }>();
/** How long a tab counts as on its way, however short the time limits of those who wait are. */
const ARRIVAL_MS = 30_000;

/** Tabs that others need as they are, see `openUrl`. */
export interface Claims {
  has(tabId: number): boolean;
  add(tabId: number): unknown;
}

/**
 * Let everyone know that a tab is on its way to an address, until it has arrived.
 * @param tabId Tab that is being sent there.
 * @param url The address.
 * @param since Position in the event order before that.
 */
function noteNavigation(tabId: number, url: URL, since: number): void {
  const entry = { href: url.href, since };
  navigating.set(tabId, entry);
  const forget = () => {
    if (navigating.get(tabId) === entry) navigating.delete(tabId);
  };
  waitForNavigation(tabId, since, 'domcontentloaded', ARRIVAL_MS).then(forget, forget);
}

/**
 * Open a tab in the background. The tab belongs to the session from the start, so no other client
 * picks it while it loads.
 * @param session MCP session id.
 * @param url Address to open.
 * @param claims Gets the tab as soon as there is one.
 * @returns The new tab, which has not loaded yet.
 */
async function createTab(session: string, url: URL, claims?: Claims): Promise<Trip> {
  const since = mark();
  const [window] = (await chrome.windows.getAll({ windowTypes: ['normal'] })).sort(
    (a, b) => Number(b.focused) - Number(a.focused),
  );
  const tab = window
    ? await chrome.tabs.create({ url: url.href, active: false, windowId: window.id })
    : (await chrome.windows.create({ url: url.href, focused: false }))!.tabs![0];
  noteUse(session, tab.id!);
  claims?.add(tab.id!);
  noteNavigation(tab.id!, url, since);
  return { tabId: tab.id!, since };
}

/** How to open an address. */
export interface OpenOptions {
  /** Skips reuse. */
  newTab?: boolean;
  /** Limits the loading. */
  timeoutMs?: number;
  /** Ends the waiting for the page, while the tab goes on loading. */
  signal?: AbortSignal;
  /**
   * Tabs that must not be brought to another address, because the script that asks works on them at
   * the same time. The chosen one is added.
   */
  claims?: Claims;
  /** Leaves tabs alone on which a script is running. For calls that do not wait for its end. */
  avoidRunning?: boolean;
  /**
   * When the script that asks was sent. A tab that the user has taken back since then is not brought
   * to another address, which would lose what they have entered there: the opening fails.
   */
  sentAt?: number;
}

/** Result of `openUrl`. */
export interface OpenedTab {
  tabId: number;
  /** Address that it was chosen for, or that it arrived at. */
  url?: string;
  how: 'reused' | 'navigated' | 'opened';
  /** Tells the client that the page is open elsewhere, too, but in use by another client. */
  note?: string;
}

/**
 * Get a tab showing a URL: reuse an open one, navigate one that shows the same page with another
 * query, or open a new tab in the background. Tabs that another client is using are left alone,
 * except that a tab both clients use already is reused when its address matches. The chosen tab
 * becomes the session's.
 * @param session MCP session id.
 * @param input Address.
 * @param options See `OpenOptions`.
 * @returns Tab id and what was done.
 */
export async function openUrl(
  session: string,
  input: string,
  options: OpenOptions = {},
): Promise<OpenedTab> {
  const { signal, claims } = options;
  const url = parseUrl(input);
  const timeoutMs = options.timeoutMs ?? 30_000;
  const key = `${session} ${url.href}`;
  let note: string | undefined;
  // Each call has its own time limit, also when several wait for the same tab.
  const arrival = async ({ tabId, since }: Trip) => {
    await waitForNavigation(tabId, since, 'domcontentloaded', timeoutMs, signal);
    return { tabId, url: (await requireTab(tabId)).url };
  };
  if (!options.newTab) {
    const all = await chrome.tabs.query({});
    // Nothing may be awaited between looking at who uses a tab and taking it.
    const pending = opening.get(key);
    if (pending) {
      const trip = await untilAborted(pending, signal);
      claims?.add(trip.tabId);
      return { ...(await arrival(trip)), how: 'reused' };
    }
    // Until it has arrived, a tab still has its old address.
    const tabs = all.map((tab) => ({ ...tab, url: navigating.get(tab.id!)?.href ?? tab.url }));
    const usable = tabs.filter((tab) => {
      const { own, others } = whoUses(session, tab.id!);
      return own || !others;
    });
    const same = matchTab(usable, url);
    if (same?.exact) {
      const tabId = same.tab.id!;
      noteUse(session, tabId);
      claims?.add(tabId);
      const trip = navigating.get(tabId);
      if (trip) return { ...(await arrival({ tabId, ...trip })), how: 'reused' };
      return { tabId, url: same.tab.url, how: 'reused' };
    }
    const isShared = ({ id }: TabInfo) => whoUses(session, id!).others;
    const hasScript = ({ id }: TabInfo) => !!options.avoidRunning && isRunning(id!);
    const free = usable.filter(
      (tab) =>
        !isShared(tab) && !navigating.has(tab.id!) && !claims?.has(tab.id!) && !hasScript(tab),
    );
    const match = matchTab(free, url);
    if (match) {
      const tabId = match.tab.id!;
      if (options.sentAt !== undefined) refuseCancelled(tabId, options.sentAt);
      noteUse(session, tabId);
      claims?.add(tabId);
      const since = mark();
      noteNavigation(tabId, url, since);
      await chrome.tabs.update(tabId, { url: url.href });
      return { ...(await arrival({ tabId, since })), how: 'navigated' };
    }
    const newTab = ({ tab }: { tab: TabInfo }, who: string) =>
      `Note: this is a new tab, because ${who} is using tab ${tab.id}, which shows the same page.`;
    const running = matchTab(usable.filter(hasScript), url);
    const taken = matchTab(tabs.filter(isShared), url);
    if (running) note = newTab(running, 'a script of yours');
    else if (taken) note = newTab(taken, 'another client');
  }
  const created = createTab(session, url, claims);
  if (!options.newTab) opening.set(key, created);
  const forget = () => opening.delete(key);
  created.then(forget, forget);
  const trip = await untilAborted(created, signal);
  return { ...(await arrival(trip)), how: 'opened', note };
}

/** Tab each MCP session worked on last, and the number of the choice that led to it. */
const sessionTabs = new Map<string, { tabId: number; choice: number }>();
let lastChoice = 0;

/**
 * Begin to choose a tab, which can take as long as a page needs to load.
 * @returns Number for `rememberTab`. Of several choices the last one that began counts, not the one
 *   whose page took longest.
 */
export const beginChoice = (): number => ++lastChoice;

/**
 * Remember the tab a session works on, and keep other clients from being given it for a while.
 * @param session MCP session id.
 * @param tabId Tab id.
 * @param choice Number from `beginChoice`; without it the choice is made now.
 */
export function rememberTab(session: string, tabId: number, choice = beginChoice()): void {
  noteUse(session, tabId);
  if (choice > (sessionTabs.get(session)?.choice ?? 0)) sessionTabs.set(session, { tabId, choice });
}

/**
 * Forget a session that ended. Its tabs stay open and are free for other clients at once.
 * @param session MCP session id.
 */
export function forgetSession(session: string): void {
  sessionTabs.delete(session);
  endUses(session);
}

/** A tab, and what it was chosen for. */
export interface Choice {
  tab: { id: number };
  /**
   * Address that the tab had when it was found by its address or title. Undefined when it was named
   * in another way, such as by its number, because then it is meant whatever it shows.
   */
  foundAt?: string;
  /** Number from `beginChoice`, for `rememberTab`. */
  choice: number;
}

/** A tab that was found for a tool call or a script. */
export interface FoundTab extends Choice {
  tab: chrome.tabs.Tab & { id: number };
  /** Tells the client when it got another tab than it may expect. */
  note?: string;
}

/** How to find a tab. */
export interface ResolveOptions extends OpenOptions {
  /**
   * Set by scripts, which may have to wait for their turn on a tab. Until then they can be cancelled,
   * and a tab that was found by its address or title can turn out to be lost, see `isStillThere`. It
   * must not become the tab of later calls that name none, so the caller remembers it once it is the
   * script's.
   */
  isTentative?: boolean;
}

/**
 * Whether a tab is still what it was found as. Before a script gets its turn on a tab, the one of
 * another client may have brought it to another page, where nobody wants the script to act.
 * @param choice The tab.
 * @returns False when it shows another address, is on its way to one, or is closed. True when its
 *   address does not matter.
 */
export async function isStillThere({ tab, foundAt }: Choice): Promise<boolean> {
  if (foundAt === undefined) return true;
  const now = await chrome.tabs.get(tab.id).catch(() => undefined);
  return !!now && (now.pendingUrl || now.url) === foundAt;
}

/**
 * Find the tab for a tool call and make it the session's current one, unless that has to wait, see
 * `ResolveOptions`. A tab that the call names is used even when another client works on it, too.
 * @param session MCP session id.
 * @param spec Tab id, "active", or part of a URL or title.
 * @param url Address to show; used when no tab is given.
 * @param options For `openUrl` as well. After an abort of `signal` the session's tab stays what it was.
 * @returns The tab. Before a script acts on it, see `isStillThere`.
 */
export async function resolveTab(
  session: string,
  spec: TabSpec,
  url?: string,
  options: ResolveOptions = {},
): Promise<FoundTab> {
  const choice = beginChoice();
  let tab: FoundTab['tab'];
  let note: string | undefined;
  let foundAt: string | undefined;
  const numeric = typeof spec === 'string' && /^\d+$/.test(spec) ? Number(spec) : spec;
  if (typeof numeric === 'number') tab = await requireTab(numeric);
  else if (typeof numeric === 'string' && /^(active|current)$/i.test(numeric.trim()))
    tab = await activeTab();
  else if (numeric) {
    const isTaken = ({ id }: chrome.tabs.Tab) => {
      const { own, others } = whoUses(session, id!);
      return others && !own;
    };
    tab = findTab(await chrome.tabs.query({}), numeric, isTaken) as typeof tab;
    foundAt = tab.url;
  } else if (url) {
    const opened = await openUrl(session, url, options);
    tab = await requireTab(opened.tabId);
    note = opened.note;
    foundAt = opened.url;
  } else {
    const last = sessionTabs.get(session)?.tabId;
    tab = last === undefined ? await activeTab() : await requireTab(last);
  }
  options.signal?.throwIfAborted();
  if (options.isTentative) noteUse(session, tab.id);
  else rememberTab(session, tab.id, choice);
  return { tab, note, foundAt, choice };
}
