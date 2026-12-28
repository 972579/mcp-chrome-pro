/** Names of the events that `page.on` knows, shared by the sandbox and the background worker. */
export const NETWORK_EVENTS = ['request', 'response', 'requestfailed', 'requestfinished'];
export const PAGE_EVENTS = [...NETWORK_EVENTS, 'console', 'pageerror', 'dialog', 'popup'];
