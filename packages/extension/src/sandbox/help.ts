/** Longer notes on parts of the API, returned by `page.help(name)` so tool definitions stay short. */
const TOPICS: Record<string, string> = {
  patterns: `Whole tasks in one run.
Search, wait for the data, read: await page.getByLabel('Order').fill('42'); const r = await page.waitForResponse('/api/orders', () => page.getByRole('button', {name: 'Search'}).click()); return r.json().rows;
All pages of a list: const rows = []; for (;;) { rows.push(...await page.locator('tbody tr').allInnerTexts()); const next = page.getByRole('button', {name: 'Next'}); if (!await next.isEnabled()) break; const first = await page.locator('tbody tr').first().textContent(); await next.click(); await expect(page.locator('tbody tr').first()).not.toHaveText(first); } return rows;
Several pages at the same time: return await Promise.all(urls.map(async (url) => { const tab = await tabs.open(url, {newTab: true}); try { return await tab.locator('h1').innerText(); } finally { await tab.close(); } })); Steps on different tabs run in parallel, about 8 tabs at a time are fine; steps on one tab need await.
A step that may fail: if (await page.getByRole('dialog').isVisible()) …, or .catch(() => null) for one that may be left out. Do not repeat a step that saves or sends something without looking at the page first.`,
  state:
    'state keeps values and functions between the runs of this connection: state.rows = async (page, table) => page.locator(table + " tr").allInnerTexts(); in a later run: return await state.rows(page, "#orders"). Give functions the page as an argument, because each run has its own. Timers and steps that a script did not wait for end with it. state is lost when a script had to be terminated, which the error says, and when the client disconnects.',
  resume:
    'A script ends after its timeoutMs, by default 30s, so give slow work more: up to 300000. No run call takes longer than about 45s, because many clients give up then. A script that needs more time goes on, and the result says what it is doing, what the page waits for, and an id. Then call run with {"resume": id} instead of code to wait further; the last answer is the result of the script. Or call it with {"stop": id} to end it, for example when it is stuck; that does not stop what the page does, so press its own cancel button afterwards if it has one. Snapshots and screenshots work meanwhile. A script that no call waits for is stopped after 60s, and its result is kept for 5 minutes.',
  locator:
    'page.locator(sel): CSS (pierces open shadow DOM), xpath=…, text=…, or a snapshot ref such as "e12". More than one match is an error: narrow it, or use .first()/.nth(i). Refs belong to the latest snapshot.',
  click:
    'click({button:"left|right|middle", clickCount, modifiers:["Shift","ControlOrMeta"], position:{x,y}, force, timeout}). Waits up to 5s until the element is visible, enabled, still and not covered; what lies under something that floats is scrolled out from under it.',
  snapshot:
    'page.snapshot({selector, search, maxChars}): accessibility tree with refs, always complete. search is a regular expression that keeps matching lines and their parents.',
  markdown:
    'page.markdown({selector, links, maxChars}): the article or main content as Markdown, without menus, forms and hidden parts. links:true keeps addresses. locator.markdown() does one element.',
  save: 'const {path} = await page.save("orders.csv", rows) writes data to a new file and returns where it is; use it instead of returning more than some thousand characters. Text stays as it is, .csv takes lists or objects, everything else becomes JSON. UTF-8; for Excel put "\\ufeff" before a text. Files go to ~/.mcp-chrome-pro/files.',
  screenshot:
    'page.screenshot({fullPage, selector, clip:{x,y,width,height}, type:"jpeg|png"}) attaches an image to the result; long pages become up to 4 images. Small elements are enlarged; {scale: 1-4} decides about that, and {padding: 20} shows what is around the element. {labels:true} marks the controls in the viewport with their refs, for icons and maps.',
  inspect:
    'await page.inspect("#save", {props: ["margin", "color"]}) or locator.inspect() tells why an element looks as it does: size, elements around and in it, flex or grid context, and for each property the rule that decides, its file and line (that of the Sass or Less source where a source map leads there), the rules it overrides, and why it has no effect. Without props: all that the page sets. {state: "hover"} looks at it as if somebody pointed at it (also active, focus, focus-visible), {pseudo: "::before"} at that part. variables says where custom properties come from, mistakes what the browser does not understand; `file` is the component in development builds of Vue and React up to 18.',
  css: `await page.css.preview(".card", {marginTop: 8, color: "teal"}) or page.css.preview("css text") tries styles out without touching the page's own; also where addStyleTag is blocked. A later value for the same selector and property replaces the earlier one. It returns changed, sizes (before → after), withoutEffect (a stronger rule, or the layout ignores it, with the reason), hadThisValueBefore, notNow (only for :hover and the like) and invalid.
undo() takes the last step back, reset(id) one, reset() all. export() returns the CSS that is left, with a comment on each line: the rule of the page to change, and its file and line.
variants(".card", {tight: {padding: 4}, loose: {padding: 16}}) shows several in one picture, for the user to choose, and leaves the page as it was.
verify() after the source was changed, and after a reload if the page needs one: compares the page's own styles with what was tried out and says what is missing. notChecked lists what applied to nothing, such as :hover rules (ok is false when nothing could be compared), partly the rules with too many elements to look at all. compare(a, b) lists in what two elements differ and why; locators of another tab are fine.
Previews last until reset, a reload, or the end of the session; export() and verify() know them after a reload, too. Last argument {frame: "iframe#x"} for an iframe.`,
  layout:
    'await page.layout({selector}) measures what is wrong with a page: overflow (what makes it wider than the window), controls that something covers and why (z-index), texts that are cut, stick out or lie on each other, elements that stick out of their box or that a flex row has squeezed, distorted images. With selector it also reports uneven gaps and elements that are not quite in line. {widths: [390, 768, 1440]} looks at several window sizes in one call.',
  styling: `From "this looks wrong" to the changed source, on any page and with any framework.
1. Look: await page.screenshot({selector: ".toolbar", padding: 20}); return [await page.measure(".toolbar > *"), await page.layout({selector: ".toolbar"})]
2. Find out why: return await page.inspect(".toolbar .save", {props: ["margin", "height"]})
3. Try, several times if need be: await page.visual.mark("before"); const r = await page.css.preview(".toolbar .save", {marginTop: 0}); await page.screenshot({selector: ".toolbar"}); return r
   Not sure which is best? page.css.variants(".toolbar", {tight: {gap: 4}, loose: {gap: 12}}) shows the user all in one picture.
4. return await page.css.export() says which rule to change in which file. Edit that rule there. What is in minified files, in a style attribute or "added by a script" has its source elsewhere: search the project for the selector.
5. Reload if the page does not do so by itself, then return [await page.css.verify(), await page.visual.diff("before")]. verify() is the proof that the source does it; without it a preview may still be what you see.
For "make it like that one": page.css.compare(a, b). For hover styles: page.hover(selector) before the screenshot, in the same run. For phones: page.layout({widths: [390, 768, 1440]}).`,
  measure:
    'await page.measure("label", "input", ".btn") gives size and place of all visible elements that match, how each one lies to the one before it (gap, which edges are in line, by how many pixels others differ), and for three or more whether gaps and sizes are the same. measure(".row > *") does a whole row.',
  emulateMedia:
    'await page.emulateMedia({colorScheme: "dark", reducedMotion: "reduce", media: "print"}) until the script ends. Do what needs it in the same run.',
  visual:
    'await page.visual.mark("before") keeps how the page looks; after a change, also in a later run or after a reload, await page.visual.diff("before", {ignore: [".clock"], threshold: 0.1}) returns the share of changed pixels, the regions with their elements, and an image with both next to each other. mark takes {selector} or {fullPage: true}. Animations are held at their end, and pictures and fonts are waited for. Use the same window size for both.',
  setViewportSize:
    'await page.setViewportSize({width: 390, height: 844, mobile: true, scale: 3}) until the script ends or setViewportSize(null). So take screenshots of several sizes in one run: for (const width of [390, 768, 1440]) { await page.setViewportSize({width, height: 900}); await page.screenshot(); }. mobile lays out like a phone, which means 980px wide for pages without a viewport meta tag, and has touch; the user agent stays.',
  console:
    'page.console({level:"error|warning|log", search, limit, clear}) returns console messages and uncaught errors, including those logged before the call.',
  network:
    'await page.network.start({url, types}) begins recording; await page.network.stop({bodies:true, search}) returns the requests; without bodies:true there are no response bodies, and pending:true marks requests that had not finished. Recording continues across calls until stop or until the client disconnects. Passwords, tokens and cookies are shown as [hidden]. For the result of one action, waitForResponse is simpler.',
  waitForResponse:
    'const r = await page.waitForResponse("/api/search", () => page.click("#go")); r.json() gives the data as soon as it arrives. The first argument is part of the address, a glob, a RegExp, or (r) => boolean; also url(), status(), ok(), headers(), text(). Playwright\'s form works too: const p = page.waitForResponse(...); await page.click(...); const r = await p. Options: {timeout}. By default a request has to be sent within 20s, and its answer may take as long as the script may. The page may still be drawing the data; use locator.waitFor() if you need the elements.',
  expect:
    'await expect(locator).toBeVisible({timeout}), toBeHidden, toBeEnabled, toBeDisabled, toBeChecked, toBeEditable, toBeFocused, toBeAttached, toBeEmpty, toBeInViewport, toHaveText, toContainText, toHaveValue, toHaveCount, toHaveAttribute, toHaveClass, toContainClass, toHaveCSS, toHaveId, toHaveRole, toHaveAccessibleName; expect(page).toHaveURL, toHaveTitle. They wait up to 5s; .not reverses them. expect(value).toBe, toEqual, toContain, toMatch, toHaveLength, toBeGreaterThan …; expect.poll(fn).toBe(…) repeats a function.',
  on: 'page.on(name, fn), once, off, and await page.waitForEvent(name, predicate | {predicate, timeout}). Names: request, response, requestfinished, requestfailed, console, pageerror, dialog, popup; waitForEvent also knows download. Bodies: await response.json(). For a dialog call dialog.accept(text) or dismiss(). Listeners end with the script; to record across calls use page.network.start().',
  waitForRequest:
    'const r = await page.waitForRequest("/api/save", () => page.click("#save")); r.method(), headers(), postData(), postDataJSON(). The first argument works as in waitForResponse.',
  route:
    'await page.route("**/api/users*", (route) => route.fulfill({json: []})). A handler calls one of fulfill({status, headers, contentType, body | json, response}), continue({url, method, headers, postData}), abort("failed"), fallback(); or changes the real answer: const r = await route.fetch(); route.fulfill({response: r, json: {...r.json(), x: 1}}). route.request() describes the request. Routes end with the script; unroute(glob) ends one earlier.',
  keyboard:
    'page.keyboard.press("ControlOrMeta+a"), type(text), insertText(text), down("Shift") … up("Shift"). Keys that are down also apply to clicks, and are released when the script ends.',
  handoff:
    'await page.handoff("Sign in, then press Done", {selector}) brings the tab to the front, shows the message there and waits until the user presses Done; an error means that they pressed Cancel. For passwords, codes and captchas, which are not yours to enter. Tell the user in the chat first, and give the run timeoutMs: 300000. Check the page afterwards.',
  request:
    'page.request(url, {method, headers, body, timeout}) sends a request from the page, with its cookies. An object body is sent as JSON. Returns {status, headers, body}.',
  setInputFiles:
    'locator.setInputFiles(path | url | [..]): absolute local paths in the folders the user allowed (by default Downloads and ~/.mcp-chrome-pro/files), or public http(s) URLs that are downloaded first.',
  waitForDownload:
    'const file = await page.waitForDownload(() => page.click("#export")) returns {path, url, size}.',
  waitForPopup:
    'const popup = await page.waitForPopup(() => page.click("a[target=_blank]")) returns the new page. Without it, the result of the run names tabs that the page has opened by then.',
  onDialog:
    'await page.onDialog("accept", "text for prompts") before the step that opens the dialog, for each page. By default alerts are accepted, confirm and prompt are dismissed. page.dialogs() lists what appeared.',
  trace:
    'await page.trace.start({reload}); …; await page.trace.stop() returns a performance summary and the trace file path. page.trace.analyze(path, insight) gives details on one insight.',
  gif: 'await page.gif.start({fps, maxWidth}); …; await page.gif.stop({path}) saves a recording as a new file and returns its path.',
  pickElement:
    'page.pickElement("Click the save button") asks the user to click an element, also in an iframe, and returns its selector, size, layout and, if known, the file of its component. Raise timeoutMs of the run.',
  tabs: 'tabs.list(); tabs.open(url,{newTab}) reuses an open tab with that URL; tabs.use(id | "active" | "part of url or title").',
  frameLocator:
    'page.frameLocator("iframe#pay").getByRole("button") works inside iframes, also cross-origin ones, and so does locator.evaluate(fn).',
  frames:
    'const frames = await page.frames() lists the page and its iframes; const f = await page.frame({url: "pay.example"}) or page.frame("name") finds one. Both are promises. Iframes that have not loaded or do not answer are left out; the result of the run says which. A frame has url(), name(), evaluate(fn, arg), locator(…) and getBy…(). If evaluate sees elements that locators of the frame do not find, the page itself holds them, as in some pages built from parts: use page.locator(…).',
  waitForLoadState:
    'page.waitForLoadState("domcontentloaded" | "load" | "networkidle"), also as goto(url, {waitUntil}). networkidle waits until there was no request for 0.5s, which some pages never reach; waiting for an element is more reliable.',
};

/**
 * Explain one part of the API.
 * @param name Topic, e.g. `route`, `page.route` or `keyboard.down`; without it the topics are listed.
 */
export function help(name?: string): string {
  if (!name) return `Topics: ${Object.keys(TOPICS).join(', ')}`;
  const topic = name.replace(/^page\./, '').replace(/\(.*$/, '');
  const related: Record<string, string> = {
    once: 'on',
    off: 'on',
    waitForEvent: 'on',
    frame: 'frames',
    preview: 'css',
    compare: 'css',
    variants: 'css',
    verify: 'css',
    styles: 'styling',
    style: 'styling',
    responsive: 'layout',
    viewport: 'setViewportSize',
  };
  return (
    TOPICS[topic] ??
    TOPICS[related[topic] ?? topic.split('.')[0]] ??
    `No notes on "${name}". Topics: ${Object.keys(TOPICS).join(', ')}`
  );
}
