/** MCP tool definitions. Kept short on purpose: clients may load them into every request. */

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, object>; required?: string[] };
  annotations?: Record<string, boolean | string>;
}

/**
 * Time limits of scripts. `queueMs` is how long one may wait for another client's script first.
 * `callMs` is how long one tool call takes at most, with all waiting. Many clients give up after 60
 * seconds. A script that takes longer goes on, and another call waits for it.
 */
export const RUN_LIMITS = {
  defaultMs: 30_000,
  maxMs: 300_000,
  queueMs: 20_000,
  callMs: 45_000,
} as const;

const TAB = {
  type: ['number', 'string'],
  description:
    'Tab id, "active" for the tab the user is looking at, or part of an open tab\'s URL or title. Default: the tab this session used last, else the active tab.',
};
const URL_PROPERTY = {
  type: 'string',
  description: 'Use the open tab showing this URL; opened in the background only if there is none.',
};

const RUN_DESCRIPTION = `Run JavaScript that drives the user's Chrome tabs. Put all steps you can foresee in one call: locate, act, wait, read, loop, branch.

The code is an async function body. It does not run in the page, so there is no \`document\` or \`window\`: use locators, or page.evaluate(fn). \`return\` a JSON value; console.log is captured. \`state\` keeps values between calls. \`page\` is the target tab, with Playwright's API; actions wait for the element.
- Navigate: page.goto(url), reload(), goBack(), goForward(), url(), title(), waitForURL(glob|RegExp), waitForLoadState('load'|'networkidle'), waitForSelector(), waitForFunction(fn)
- Results: const r = await page.waitForResponse('/api/part', () => page.click('#go')); r.json() is the data. Or locator.waitFor() for new elements. Do not guess with waitForTimeout: these return at once when the result is there.
- Check: await expect(locator).toBeVisible(), .toHaveText(), .toHaveCount(), .not…; expect(page).toHaveURL(); these wait up to 5s
- Locate: page.locator(css | xpath=… | text=… | ref from snapshot like "e12"), getByRole(role,{name}), getByText, getByLabel, getByPlaceholder, getByTestId, getByTitle, getByAltText, frameLocator(sel), await page.frames(); chain with .locator .filter({hasText,has,visible}) .first() .last() .nth(i)
- Act: click({button,modifiers,position}), dblclick, fill, press, pressSequentially, check, uncheck, selectOption, setInputFiles(path|url), hover, focus, dragTo(locator), scrollIntoViewIfNeeded; page.keyboard, page.mouse
- Events: page.on/once('request'|'response'|'console'|'pageerror'|'dialog'|'popup', fn), page.waitForEvent(name), page.route(glob, r => r.fulfill({json})|r.continue()|r.abort()); they last until the script ends
- Read: textContent, innerText, inputValue, getAttribute, count, all, allInnerTexts, isVisible, boundingBox, waitFor({state}); page.evaluate(fn,arg) in the page; page.snapshot({search}), page.markdown() for articles, page.text(sel?), page.content(); page.save('rows.csv', rows) writes large data to a file and returns its path
- Styles, see page.help('styling'): locator.inspect({props,state,pseudo}) says which rule decides and where it is written; page.measure(a, b) gives gaps and alignment; page.layout({selector,widths}) finds what is wrong; page.css.preview(selector,{…}) tries styles out, .variants(), .undo(), .reset(), .compare(a, b), .export() with places in the source, .verify() after the source was changed; page.visual.mark(name), .diff(name)
- Developer: page.console(), page.network.start()/stop({bodies:true}), page.request(url,{method,headers,body}), page.screenshot() (attached to the result), page.onDialog('accept'|'dismiss',text), page.waitForDownload(fn), page.waitForPopup(fn), page.setViewportSize({width,height,mobile}) until the script ends, page.trace.start()/stop(), page.gif.start()/stop()
- User: page.handoff(message) lets the user sign in, solve a captcha or enter a code in the tab and waits for them (timeoutMs: 300000); page.pickElement(prompt)
- Tabs: tabs.list(), tabs.open(url), tabs.use(tab) return pages; page.bringToFront(), page.close()
Agents that share one connection must each open their own tab (tabs tool, newTab:true) and pass its tab id in every call.
page.help(name) explains one of these.`;

export const TOOLS: ToolDefinition[] = [
  {
    name: 'run',
    description: RUN_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Async function body.' },
        tab: TAB,
        url: URL_PROPERTY,
        timeoutMs: {
          type: 'number',
          description: `Time limit for the whole script (default ${RUN_LIMITS.defaultMs}, max ${RUN_LIMITS.maxMs}); raise it for slow work. After about ${RUN_LIMITS.callMs / 1000}s a result says that it is still running, and its id.`,
        },
        resume: {
          type: 'string',
          description: 'Instead of code: wait further for the running script with this id.',
        },
        stop: { type: 'string', description: 'Instead of code: end the script with this id.' },
      },
    },
    annotations: { title: 'Run a browser script', openWorldHint: true },
  },
  {
    name: 'snapshot',
    description:
      'Read a page as an accessibility tree with element refs (e12) that `run` accepts as locators. Cheaper than a screenshot. Repeated on the same page, it returns only what changed.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: TAB,
        url: URL_PROPERTY,
        selector: { type: 'string', description: 'Only this part of the page.' },
        search: {
          type: 'string',
          description: 'Only lines matching this regular expression, with their parents.',
        },
        full: {
          type: 'boolean',
          description: 'Everything, also when you were shown this page before.',
        },
        maxChars: { type: 'number', description: 'Output limit (default 20000).' },
      },
    },
    // Not read-only: `url` opens or navigates a tab, which sends a request to any address.
    annotations: { title: 'Read a page', readOnlyHint: false, openWorldHint: true },
  },
  {
    name: 'screenshot',
    description:
      'Take a screenshot of a tab, also in the background. Use when layout or images matter.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: TAB,
        url: URL_PROPERTY,
        selector: { type: 'string', description: 'Only this element.' },
        fullPage: { type: 'boolean', description: 'The whole scrollable page.' },
        labels: {
          type: 'boolean',
          description: 'Mark the visible controls with refs (e12) that `run` accepts as locators.',
        },
        path: {
          type: 'string',
          description: 'Save to this absolute path, a new file, instead of returning the image.',
        },
      },
    },
    // Not read-only: `url` as above, and `path` writes a file.
    annotations: { title: 'Screenshot', readOnlyHint: false, openWorldHint: true },
  },
  {
    name: 'tabs',
    description:
      'List, open, close or activate tabs. `open` reuses a tab that already shows the URL unless another client is using it, and never steals focus.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'open', 'close', 'activate'],
          description: 'Default: list.',
        },
        tab: TAB,
        url: { type: 'string', description: 'URL to open.' },
        newTab: { type: 'boolean', description: 'With open: always create a new tab.' },
      },
    },
    annotations: { title: 'Tabs' },
  },
];

/**
 * Clamp a script time limit.
 * @param value Raw `timeoutMs` argument; anything but a finite number means the default.
 * @returns Milliseconds between 1000 and the maximum.
 */
export function runTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return RUN_LIMITS.defaultMs;
  return Math.min(Math.max(Math.round(value), 1000), RUN_LIMITS.maxMs);
}
