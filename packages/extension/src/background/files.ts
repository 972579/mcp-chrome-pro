/** File uploads, downloads and pages opened by an action. */
import { RUN_LIMITS } from '@mcp-chrome-pro/protocol';
import { askBridge } from './bridge-link';
import { poll } from './clock';
import { send } from './debugger';
import { runEngine, type OperationContext } from './engine-client';
import { callInFrame } from './frame-scripts';
import { ToolError } from './errors';
import { waitForLoadState } from './navigation';
import { takeTurn } from './turns';

/**
 * Page-side source that finds and unmarks elements marked by the engine, also inside open shadow
 * roots and same-origin iframes.
 * @param token Mark to look for.
 * @returns Expression evaluating to an array of elements.
 */
export function markedElements(token: string): string {
  return `(() => {
    const found = [];
    const visit = (root) => {
      for (const e of root.querySelectorAll('[data-mcp-mark="${token}"]')) { e.removeAttribute('data-mcp-mark'); found.push(e); }
      for (const e of root.querySelectorAll('*')) {
        if (e.shadowRoot) visit(e.shadowRoot);
        if (e.tagName === 'IFRAME') try { if (e.contentDocument) visit(e.contentDocument); } catch {}
      }
    };
    visit(document);
    return found;
  })()`;
}

/**
 * Put files into a file input. The input may be hidden, or be addressed through its label.
 * @param ctx Tab, timeout and abort signal.
 * @param selector Playwright selector or ref.
 * @param files Absolute local paths or public http(s) addresses; an empty list clears the input.
 */
export async function setInputFiles(
  ctx: OperationContext,
  selector: string,
  files: string[],
): Promise<void> {
  const paths = await Promise.all(
    files.map(async (file) => {
      if (typeof file !== 'string')
        throw new ToolError('setInputFiles needs absolute paths or http(s) URLs');
      const { path } = /^https?:\/\//i.test(file)
        ? await askBridge('fetchFile', { url: file })
        : await askBridge('checkFile', { path: file });
      return path;
    }),
  );
  const token = crypto.randomUUID();
  const what = `set files of "${selector}"`;
  const { target } = await runEngine(ctx, 'mark', { selector, token }, what);
  const expression = `(() => { const e = ${markedElements(token)}[0]; const input = e?.tagName === 'LABEL' ? e.control : e; return input?.type === 'file' ? input : null; })()`;
  const setFiles = async ({ result }: any, sessionId?: string) => {
    const { objectId } = result;
    if (!objectId) throw new ToolError(`${what}: it is not a file input`);
    try {
      await send(ctx.tabId, 'DOM.setFileInputFiles', { files: paths, objectId }, sessionId);
    } finally {
      send(ctx.tabId, 'Runtime.releaseObject', { objectId }, sessionId).catch(() => undefined);
    }
  };
  if (target.frameId) await callInFrame(ctx, target.frameId, expression, setFiles, false);
  else await setFiles(await send(ctx.tabId, 'Runtime.evaluate', { expression }));
}

/** Something a script announced it is waiting for, before the action that causes it. */
interface Expectation {
  id?: number;
  stop: () => void;
}

const expectations = new Map<string, Expectation>();

/**
 * Watch an event source for the first matching item.
 * @param subscribe Starts watching; returns the function that stops it.
 * @returns Token for `take`.
 */
function expect(subscribe: (found: (id: number) => void) => () => void): string {
  const token = crypto.randomUUID();
  const expectation: Expectation = { stop: () => undefined };
  expectation.stop = subscribe((id) => (expectation.id ??= id));
  expectations.set(token, expectation);
  // A script may fail between the announcement and the wait.
  setTimeout(() => {
    expectation.stop();
    expectations.delete(token);
  }, 10 * 60_000);
  return token;
}

/**
 * Wait for an announced event.
 * @param ctx Tab, timeout and abort signal.
 * @param token Token from `expect`.
 * @param what Description for the timeout error.
 * @returns Id of the item that appeared.
 */
async function take(ctx: OperationContext, token: string, what: string): Promise<number> {
  const expectation = expectations.get(token);
  if (!expectation) throw new ToolError(`${what}: nothing was announced`);
  try {
    return await poll(
      async () =>
        expectation.id === undefined
          ? { done: false, why: 'nothing happened' }
          : { done: true, value: expectation.id },
      ctx.timeoutMs,
      what,
      ctx.signal,
    );
  } finally {
    expectation.stop();
    expectations.delete(token);
  }
}

/**
 * Drop an announcement that nobody will wait for any more.
 * @param token Token from an `expect…` function; unknown ones are ignored.
 */
export function forgetExpectation(token: string): void {
  expectations.get(token)?.stop();
  expectations.delete(token);
}

/**
 * Start watching for a download. Chrome does not tell which tab a download comes from, so only one
 * script at a time may expect one. The next gets its turn as soon as the download has started, not
 * when it is complete.
 * @param signal Abort signal of the current run.
 * @returns Token for `waitForDownload`; rejects when another script keeps waiting for its download.
 */
export async function expectDownload(signal: AbortSignal): Promise<string> {
  const seconds = RUN_LIMITS.queueMs / 1000;
  const busy = `Another script has been waiting for a download to start for ${seconds}s, so this one was not started. Try again.`;
  const { end } = await takeTurn('download', () => busy, signal);
  return expect((found) => {
    const stop = () => {
      chrome.downloads.onCreated.removeListener(onCreated);
      end();
    };
    const onCreated = (item: chrome.downloads.DownloadItem) => {
      found(item.id);
      stop();
    };
    chrome.downloads.onCreated.addListener(onCreated);
    return stop;
  });
}

/**
 * Wait until the announced download is on disk.
 * @param ctx Tab, timeout and abort signal.
 * @param token Token from `expectDownload`.
 * @returns Path, address and size of the file.
 */
export async function waitForDownload(
  ctx: OperationContext,
  token: string,
): Promise<{ path: string; url: string; size: number }> {
  const id = await take(ctx, token, 'wait for download');
  return poll(
    async () => {
      const [item] = await chrome.downloads.search({ id });
      if (item?.state === 'interrupted') throw new ToolError(`The download failed: ${item.error}`);
      if (item?.state !== 'complete')
        return {
          done: false,
          why: 'the download is not finished; Chrome may be asking where to save it',
        };
      return {
        done: true,
        value: { path: item.filename, url: item.finalUrl || item.url, size: item.fileSize },
      };
    },
    ctx.timeoutMs,
    'wait for download',
    ctx.signal,
  );
}

/**
 * Start watching for a tab or window opened by a page.
 * @param tabId Tab that opens it.
 * @returns Token for `waitForPopup`.
 */
export function expectPopup(tabId: number): string {
  return expect((found) => watchPopups(tabId, found));
}

/**
 * Report tabs and windows opened by a page.
 * @param tabId Tab that opens them.
 * @param found Receives the id of each new tab, possibly twice.
 * @returns Function that stops reporting.
 */
export function watchPopups(tabId: number, found: (id: number) => void): () => void {
  const onTarget = (details: { sourceTabId: number; tabId: number }) => {
    if (details.sourceTabId === tabId) found(details.tabId);
  };
  const onCreated = (tab: chrome.tabs.Tab) => {
    if (tab.openerTabId === tabId && tab.id !== undefined) found(tab.id);
  };
  chrome.webNavigation.onCreatedNavigationTarget.addListener(onTarget);
  chrome.tabs.onCreated.addListener(onCreated);
  return () => {
    chrome.webNavigation.onCreatedNavigationTarget.removeListener(onTarget);
    chrome.tabs.onCreated.removeListener(onCreated);
  };
}

/**
 * Wait for the announced tab and for its document.
 * @param ctx Tab, timeout and abort signal.
 * @param token Token from `expectPopup`.
 * @returns Id of the new tab.
 */
export async function waitForPopup(ctx: OperationContext, token: string): Promise<number> {
  const id = await take(ctx, token, 'wait for popup');
  await waitForLoadState(id, 'domcontentloaded', ctx.timeoutMs, ctx.signal);
  return id;
}

/** Kinds of files a script may write. None of them runs when it is opened by mistake. */
const DATA_FILE = /\.(?:json|jsonl|csv|tsv|txt|md|xml|log)$/i;
/** Chrome refuses larger messages to the bridge; base64 adds a third. */
const MAX_FILE_BYTES = 40 * 1024 * 1024;

/**
 * Write text to a new file in the bridge's files folder, for data that is too long for a result.
 * @param name File name without a folder.
 * @param text Content.
 * @returns Where the file is and how large.
 */
export async function saveText(
  name: unknown,
  text: string,
): Promise<{ path: string; bytes: number }> {
  if (typeof name !== 'string' || /[\\/]/.test(name) || !DATA_FILE.test(name))
    throw new ToolError(
      'page.save needs a file name without a folder, ending in .json, .jsonl, .csv, .tsv, .txt, .md, .xml or .log. The result tells where the file is.',
    );
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_FILE_BYTES)
    throw new ToolError(
      `page.save: ${Math.round(bytes.length / 1024 / 1024)} MB are too much for one file, the limit is 40 MB. Use several.`,
    );
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const { path } = await askBridge('saveFile', { name, base64: btoa(binary) });
  return { path, bytes: bytes.length };
}
