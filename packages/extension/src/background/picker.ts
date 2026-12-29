/** Lets the user point at an element for the model. */
import type { PointedElement } from '@mcp-chrome-pro/engine';
import { callEngine, enterFrame, type OperationContext } from './engine-client';
import { ToolError } from './errors';
import { inspect } from './styles';

/** Deepest nesting of iframes that is followed. */
const MAX_DEPTH = 5;

/**
 * Runs in the page: highlight the element under the mouse and wait for a click or Escape.
 * @param prompt Text shown to the user.
 * @returns Clicked point, or null when the user cancelled.
 */
function pickInPage(prompt: string): Promise<{ x: number; y: number } | null> {
  document.getElementById('mcp-chrome-pro-picker')?.remove();
  const host = document.createElement('div');
  host.id = 'mcp-chrome-pro-picker';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>
    :host { all: initial; }
    .shield { position: fixed; inset: 0; z-index: 2147483647; cursor: crosshair; }
    .box { position: fixed; border: 2px solid #1a73e8; background: rgb(26 115 232 / .15); border-radius: 3px; pointer-events: none; }
    .note { position: fixed; top: 12px; left: 50%; transform: translateX(-50%); max-width: 80vw; padding: 8px 14px;
      font: 14px/1.4 system-ui; color: #fff; background: #202124; border-radius: 8px; pointer-events: none; }
  </style><div class="shield"><div class="box"></div><div class="note" role="status"></div></div>`;
  const shield = root.querySelector<HTMLElement>('.shield')!;
  const box = root.querySelector<HTMLElement>('.box')!;
  root.querySelector('.note')!.textContent = `${prompt} (Esc to cancel)`;
  document.documentElement.append(host);
  return new Promise((resolve) => {
    const finish = (result: { x: number; y: number } | null) => {
      removeEventListener('keydown', onKey, true);
      host.remove();
      resolve(result);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      finish(null);
    };
    addEventListener('keydown', onKey, true);
    shield.addEventListener('mousemove', (event) => {
      shield.style.pointerEvents = 'none';
      const rect = document.elementFromPoint(event.clientX, event.clientY)?.getBoundingClientRect();
      shield.style.pointerEvents = '';
      if (rect)
        Object.assign(box.style, {
          left: `${rect.x}px`,
          top: `${rect.y}px`,
          width: `${rect.width}px`,
          height: `${rect.height}px`,
        });
    });
    shield.addEventListener('click', (event) => finish({ x: event.clientX, y: event.clientY }));
  });
}

/**
 * Find the element at a point, going into iframes.
 * @param tabId Tab id.
 * @param point Point in the main viewport.
 * @returns The innermost element, with a selector that leads to it from the page. Rejects when it is
 *   gone.
 */
async function elementAt(
  tabId: number,
  point: { x: number; y: number },
): Promise<Pick<PointedElement, 'selector' | 'preview'>> {
  let frameId = 0;
  let prefix = '';
  let at = point;
  for (let depth = 0; ; depth += 1) {
    const reply = await callEngine(tabId, frameId, 'describe', at);
    if (reply.s !== 'ok' || !reply.v) throw new ToolError('The selected element is gone.');
    const { selector, preview, origin } = reply.v as PointedElement;
    const found = { selector: prefix + selector, preview };
    const inner = origin && depth < MAX_DEPTH && (await enterFrame(tabId, frameId, selector));
    // An iframe that cannot be read is all that there is to select.
    if (!inner) return found;
    prefix = inner.prefix(found.selector);
    frameId = inner.frameId;
    at = { x: at.x - origin.x, y: at.y - origin.y };
  }
}

/**
 * Bring the tab to the front and ask the user to click an element.
 * @param ctx Tab and abort signal.
 * @param prompt What the user should click.
 * @returns Selector and short description of the element, also inside of iframes, with its size,
 *   its place in the layout, and the file of its component if known.
 */
export async function pickElement(
  ctx: OperationContext,
  prompt = 'Click the element',
): Promise<unknown> {
  const { tabId, signal } = ctx;
  const tab = await chrome.tabs.update(tabId, { active: true });
  if (tab) await chrome.windows.update(tab.windowId, { focused: true });
  const target = { tabId };
  const removeOverlay = () =>
    chrome.scripting
      .executeScript({
        target,
        func: () => document.getElementById('mcp-chrome-pro-picker')?.remove(),
      })
      .catch(() => undefined);
  const aborted = new Promise<never>((_, reject) =>
    signal?.addEventListener(
      'abort',
      () => {
        void removeOverlay();
        reject(signal.reason);
      },
      { once: true },
    ),
  );
  const picked = chrome.scripting.executeScript({
    target,
    func: pickInPage,
    args: [String(prompt)],
  });
  const [result] = await Promise.race([picked, aborted]);
  if (!result?.result) throw new ToolError('The user cancelled the selection.');
  const { selector, preview } = await elementAt(tabId, result.result);
  const { box, layout, file } = await inspect(ctx, selector, { props: [] });
  return { selector, preview, ...(file ? { file } : {}), box, layout };
}
