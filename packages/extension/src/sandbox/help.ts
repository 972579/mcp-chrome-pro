/** Longer notes on parts of the API, returned by `page.help(name)` so tool definitions stay short. */
const TOPICS: Record<string, string> = {
  locator:
    'page.locator(sel): CSS (pierces open shadow DOM), xpath=…, text=…, or a snapshot ref such as "e12". More than one match is an error: narrow it, or use .first()/.nth(i). Refs belong to the latest snapshot.',
  click:
    'click({button:"left|right|middle", clickCount, modifiers:["Shift","ControlOrMeta"], position:{x,y}, force, timeout}). Waits up to 5s until the element is visible, enabled, still and not covered.',
  snapshot:
    'page.snapshot({selector, search, maxChars}): accessibility tree with refs. search is a regular expression that keeps matching lines and their parents.',
  screenshot:
    'page.screenshot({fullPage, selector, clip:{x,y,width,height}, type:"jpeg|png"}) attaches an image to the result.',
  console:
    'page.console({level:"error|warning|log", search, limit, clear}) returns console messages and uncaught errors, including those logged before the call.',
  network:
    'await page.network.start({url, types}) begins recording; await page.network.stop({bodies:true, search}) returns the requests; without bodies:true there are no response bodies, and pending:true marks requests that had not finished. Recording continues across calls until stop or until the client disconnects. Passwords, tokens and cookies are shown as [hidden]. For the result of one action, waitForResponse is simpler.',
  waitForResponse:
    'const r = await page.waitForResponse("/api/search", () => page.click("#go")); r.json() gives the data as soon as it arrives. The first argument is part of the address, a glob, a RegExp, or (r) => boolean; also url(), status(), ok(), headers(), text(). Playwright\'s form works too: const p = page.waitForResponse(...); await page.click(...); const r = await p. Options: {timeout} (default 20s). The page may still be drawing the data; use locator.waitFor() if you need the elements.',
  request:
    'page.request(url, {method, headers, body, timeout}) sends a request from the page, with its cookies. An object body is sent as JSON. Returns {status, headers, body}.',
  setInputFiles:
    'locator.setInputFiles(path | url | [..]): absolute local paths in the folders the user allowed (by default Downloads and ~/.mcp-chrome-pro/files), or public http(s) URLs that are downloaded first.',
  waitForDownload:
    'const file = await page.waitForDownload(() => page.click("#export")) returns {path, url, size}.',
  waitForPopup:
    'const popup = await page.waitForPopup(() => page.click("a[target=_blank]")) returns the new page.',
  onDialog:
    'await page.onDialog("accept", "text for prompts") before the step that opens the dialog. By default alerts are accepted, confirm and prompt are dismissed. page.dialogs() lists what appeared.',
  trace:
    'await page.trace.start({reload}); …; await page.trace.stop() returns a performance summary and the trace file path. page.trace.analyze(path, insight) gives details on one insight.',
  gif: 'await page.gif.start({fps, maxWidth}); …; await page.gif.stop({path}) saves a recording as a new file and returns its path.',
  pickElement:
    'page.pickElement("Click the save button") asks the user to click an element and returns its selector. Raise timeoutMs of the run.',
  tabs: 'tabs.list(); tabs.open(url,{newTab}) reuses an open tab with that URL; tabs.use(id | "active" | "part of url or title").',
  frameLocator:
    'page.frameLocator("iframe#pay").getByRole("button") works inside iframes, also cross-origin ones.',
};

/**
 * Explain one part of the API.
 * @param name Topic; without it the topics are listed.
 */
export function help(name?: string): string {
  if (!name) return `Topics: ${Object.keys(TOPICS).join(', ')}`;
  return (
    TOPICS[name.replace(/^page\./, '').replace(/\(.*$/, '')] ??
    `No notes on "${name}". Topics: ${Object.keys(TOPICS).join(', ')}`
  );
}
