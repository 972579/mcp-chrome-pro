/** Hands a tab to the user for a step that only they can do, such as signing in. */
import { markAttribute } from '@mcp-chrome-pro/engine/marks';
import { sleep } from './clock';
import { runEngine, type OperationContext } from './engine-client';
import { ToolError } from './errors';
import { mark as now, waitForNavigation } from './navigation';
import type { Run } from './page-api';
import { requireTab } from './tabs';

const CARD_ID = 'mcp-chrome-pro-handoff';
/** A run that ends sooner gives the user no chance. */
const MIN_RUN_MS = 60_000;
/** How long to wait before looking again at a page that is being replaced. */
const RELOAD_MS = 200;

/**
 * Runs in the page: show what the user is asked to do, and wait for their answer.
 * @param id Element id of the card.
 * @param message What to do.
 * @param mark Attribute that marks the element to point at, or null.
 * @returns `done` or `closed`, as the user decides. Never settles when the page goes away.
 */
function askInPage(id: string, message: string, mark: string | null): Promise<'done' | 'closed'> {
  document.getElementById(id)?.remove();
  const host = document.createElement('div');
  host.id = id;
  // Closed, so that the page cannot press the button.
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>
    :host { all: initial; }
    .card { position: fixed; top: 16px; right: 16px; z-index: 2147483647; width: 300px; box-sizing: border-box;
      padding: 14px 16px; font: 14px/1.45 system-ui; color: #202124; background: #fff; border-radius: 12px;
      box-shadow: 0 4px 24px rgb(0 0 0 / .28); }
    .from { font-size: 12px; opacity: .7; margin-bottom: 4px; }
    .text { overflow-wrap: anywhere; max-height: 40vh; overflow-y: auto; white-space: pre-wrap; }
    .row { display: flex; gap: 8px; justify-content: flex-end; margin-top: 12px; }
    button { font: inherit; padding: 6px 14px; border-radius: 8px; border: 1px solid #dadce0; background: none; color: inherit; cursor: pointer; }
    .done { color: #fff; background: #1a73e8; border-color: #1a73e8; }
    .ring { position: fixed; z-index: 2147483646; border: 3px solid #1a73e8; border-radius: 8px; pointer-events: none; display: none; }
    @media (prefers-color-scheme: dark) { .card { color: #e8eaed; background: #292a2d; } button { border-color: #5f6368; } }
  </style><div class="ring"></div><div class="card" role="dialog" aria-label="MCP Chrome Pro">
    <div class="from">MCP Chrome Pro</div><div class="text"></div>
    <div class="row"><button class="close"></button><button class="done"></button></div></div>`;
  const chinese = /^zh/i.test(navigator.language);
  const find = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  find('.text').textContent = message;
  find('.close').textContent = chinese ? '取消' : 'Cancel';
  find('.done').textContent = chinese ? '完成' : 'Done';
  document.documentElement.append(host);
  const target = mark ? document.querySelector(`[${mark}]`) : null;
  target?.removeAttribute(mark!);
  target?.scrollIntoView({ block: 'center' });
  const ring = find('.ring');
  const follow = () => {
    if (!host.isConnected || !target) return;
    const { x, y, width, height } = target.getBoundingClientRect();
    ring.style.cssText = `display:${target.isConnected ? 'block' : 'none'};left:${x - 6}px;top:${y - 6}px;width:${width + 6}px;height:${height + 6}px`;
    requestAnimationFrame(follow);
  };
  follow();
  return new Promise((resolve) => {
    const on = (selector: string, answer: 'done' | 'closed') =>
      find(selector).addEventListener('click', (event) => {
        if (!event.isTrusted) return;
        host.remove();
        resolve(answer);
      });
    on('.done', 'done');
    on('.close', 'closed');
  });
}

/**
 * Bring the tab to the front, show the user a request, and wait until they have dealt with it. The
 * request comes back after navigations, because signing in often takes several pages. Dialogs are
 * left to the user meanwhile.
 * @param run Current run, whose time limit has to give the user a chance.
 * @param ctx Tab, timeout and abort signal.
 * @param message What the user should do.
 * @param selector Element to point at, in the main frame.
 * @returns Resolves when the user pressed Done; rejects when they pressed Cancel or time is up.
 */
export async function handOff(
  run: Run,
  ctx: OperationContext,
  message: string,
  selector?: string,
): Promise<void> {
  if (typeof message !== 'string' || !message.trim())
    throw new ToolError('handoff needs a message that tells the user what to do');
  if (run.timeoutMs < MIN_RUN_MS)
    throw new ToolError(
      'handoff waits for the user, so the run needs more time: pass timeoutMs: 300000. If that is not enough, call handoff again.',
    );
  const { tabId, signal } = ctx;
  let mark: string | null = null;
  if (selector) {
    const token = crypto.randomUUID();
    mark = markAttribute(token);
    const { target } = await runEngine(ctx, 'mark', { selector, token }, 'handoff');
    // In an iframe nothing can be pointed at, but the message is still useful.
    if (target.frameId) mark = null;
  }
  const tab = await chrome.tabs.update(tabId, { active: true });
  if (tab) await chrome.windows.update(tab.windowId, { focused: true });
  const aborted = new Promise<never>((_, reject) =>
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
  );
  aborted.catch(() => undefined);
  const ended = new AbortController();
  const watching = signal ? AbortSignal.any([signal, ended.signal]) : ended.signal;
  run.handedOver = true;
  try {
    for (;;) {
      // A page that Chrome keeps for the back button never reports that its card is gone.
      const replaced = waitForNavigation(tabId, now(), 'commit', run.timeoutMs, watching).catch(
        () => undefined,
      );
      const shown = chrome.scripting
        .executeScript({
          target: { tabId },
          func: askInPage,
          args: [CARD_ID, message, mark],
          injectImmediately: true,
        })
        .then(
          ([result]) => result?.result,
          // The page was replaced, or cannot show the card right now.
          () => undefined,
        );
      const answer = await Promise.race([shown, replaced, aborted]);
      if (answer === 'done') return;
      if (answer === 'closed')
        throw new ToolError('The user pressed Cancel. Ask them in the chat how to go on.');
      await requireTab(tabId);
      await sleep(RELOAD_MS, signal);
    }
  } finally {
    ended.abort();
    run.handedOver = false;
    chrome.scripting
      .executeScript({
        target: { tabId },
        func: (id: string) => document.getElementById(id)?.remove(),
        args: [CARD_ID],
      })
      .catch(() => undefined);
  }
}
