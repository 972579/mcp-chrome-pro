/**
 * Playwright methods that do not exist here, with what to use instead. Models write them from
 * memory, and "is not a function" would not tell them how to go on.
 */
const PAGE: Record<string, string> = {
  $: 'Use page.locator(selector).',
  $$: 'Use await page.locator(selector).all().',
  addInitScript: 'Run page.evaluate(fn) after page.goto().',
  addLocatorHandler: 'Check for the overlay with locator.isVisible() where it can appear.',
  context:
    'Use tabs.list(), tabs.open(url) and tabs.use(tab) for other pages. Cookies are not readable; page.request(url) sends them.',
  evaluateHandle: 'Use page.locator(selector).evaluate(fn).',
  exposeFunction: 'Return data from page.evaluate(fn), or listen with page.on("console").',
  pause: 'Use page.handoff(message) to let the user do something.',
  pdf: 'Use page.screenshot({fullPage: true}).',
  setContent: 'Use page.evaluate(html => { document.body.innerHTML = html }, html).',
  setDefaultNavigationTimeout: 'Pass {timeout} to the call.',
  setDefaultTimeout: 'Pass {timeout} to the call.',
  setExtraHTTPHeaders:
    'Use page.route("**", r => r.continue({headers: {...r.request().headers(), name: value}})).',
  tap: 'Use click().',
  video: 'Use page.gif.start() and page.gif.stop().',
  viewportSize: 'Use page.evaluate(() => ({width: innerWidth, height: innerHeight})).',
  workers: 'Use page.evaluate(fn).',
};
const LOCATOR: Record<string, string> = {
  elementHandle: 'Locators can be used directly.',
  elementHandles: 'Use all().',
  evaluateHandle: 'Use evaluate(fn).',
  highlight: 'Use page.screenshot({labels: true}).',
  tap: 'Use click().',
};

/**
 * Add methods to a class that throw the advice.
 * @param prototype Prototype to extend; methods it has are kept.
 * @param name How the object is called in the message.
 * @param advice Advice by method name.
 */
function install(prototype: object, name: string, advice: Record<string, string>): void {
  for (const [method, text] of Object.entries(advice)) {
    if (method in prototype) continue;
    Object.defineProperty(prototype, method, {
      value: () => {
        throw new Error(`${name}.${method} is not available here. ${text}`);
      },
    });
  }
}

/**
 * Explain missing Playwright methods.
 * @param page Prototype of pages.
 * @param locator Prototype of locators.
 */
export function explainUnsupported(page: object, locator: object): void {
  install(page, 'page', PAGE);
  install(locator, 'locator', LOCATOR);
}
