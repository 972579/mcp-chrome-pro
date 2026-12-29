/**
 * Offscreen document: holds the sandboxed iframe and relays messages between it and the service
 * worker. The sandbox has an opaque origin and cannot use extension APIs, so it needs this relay.
 */
import type { FromSandbox, ToSandbox } from '../../background/script-runner';
import { nameCall } from '../../background/steps';

let port: chrome.runtime.Port | undefined;

const frame = document.createElement('iframe');
frame.src = 'sandbox.html';
const ready = new Promise<void>((resolve) => {
  addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow) return;
    if (event.data === 'ready') resolve();
    else forward(event.data);
  });
});
document.body.append(frame);

/**
 * Pass a message from the sandbox on. Chrome refuses those that are too large, which the script has
 * to hear, because it would wait for its answer until its time is up.
 * @param message Call, log line or result of a script.
 */
function forward(message: FromSandbox): void {
  try {
    port?.postMessage(message);
  } catch (error) {
    if (message.type !== 'call') throw error;
    const { session, id, method, args } = message;
    const text = `${nameCall(method, args)}: this is too much data for one call. Chrome takes 64 MB, in which quotes and line breaks count twice. Use several calls.`;
    const reply: ToSandbox = { type: 'reply', session, id, error: text };
    frame.contentWindow?.postMessage(reply, '*');
  }
}

chrome.runtime.onConnect.addListener((connection) => {
  if (connection.name !== 'sandbox' || connection.sender?.id !== chrome.runtime.id) return;
  port = connection;
  connection.onMessage.addListener(async (message: unknown) => {
    await ready;
    frame.contentWindow?.postMessage(message, '*');
  });
});
