/**
 * Offscreen document: holds the sandboxed iframe and relays messages between it and the service
 * worker. The sandbox has an opaque origin and cannot use extension APIs, so it needs this relay.
 */
let port: chrome.runtime.Port | undefined;

const frame = document.createElement('iframe');
frame.src = 'sandbox.html';
const ready = new Promise<void>((resolve) => {
  addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow) return;
    if (event.data === 'ready') resolve();
    else port?.postMessage(event.data);
  });
});
document.body.append(frame);

chrome.runtime.onConnect.addListener((connection) => {
  if (connection.name !== 'sandbox' || connection.sender?.id !== chrome.runtime.id) return;
  port = connection;
  connection.onMessage.addListener(async (message: unknown) => {
    await ready;
    frame.contentWindow?.postMessage(message, '*');
  });
});
