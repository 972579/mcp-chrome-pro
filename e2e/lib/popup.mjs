/** Opens the extension's popup as a tab, where tests can read and click it. */
import assert from 'node:assert/strict';

/**
 * Open the popup's page in a tab, in English whatever the computer's language is.
 * @param {object} chrome Browser from `launch`.
 * @returns {Promise<{evaluate: (code: string) => Promise<any>, until: (code: string) => Promise<void>, isOpen: () => Promise<boolean>, press: (label: string) => Promise<void>, shows: (text: string) => Promise<void>, close: () => Promise<void>}>}
 *   `evaluate` runs an expression in the page like a click of the user would; `until` waits for one
 *   to become true, `shows` for a text and `press` for a button, which it clicks. A reload of the
 *   extension closes the popup.
 */
export async function openPopup(chrome) {
  const { targetId } = await chrome.cdp('Target.createTarget', { url: 'about:blank' });
  const attached = await chrome.cdp('Target.attachToTarget', { targetId, flatten: true });
  const cdp = (method, params) => chrome.cdp(method, params, attached.sessionId);
  await cdp('Page.enable');
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: "if (globalThis.chrome?.i18n) chrome.i18n.getUILanguage = () => 'en-US'",
  });
  await cdp('Page.navigate', { url: `chrome-extension://${chrome.extensionId}/popup.html` });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await cdp('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description);
    return result.value;
  };
  const until = async (expression) => {
    for (const end = Date.now() + 8000; Date.now() < end;) {
      if (await evaluate(expression).catch(() => false)) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`${expression}\n${await evaluate('document.body.innerText')}`);
  };
  const button = (label) =>
    `[...document.querySelectorAll('button')].find((b) => b.checkVisibility() && !b.disabled && b.textContent === ${JSON.stringify(label)})`;
  return {
    evaluate,
    until,
    shows: (text) => until(`document.body.innerText.includes(${JSON.stringify(text)})`),
    press: async (label) => {
      await until(`!!${button(label)}`);
      await evaluate(`${button(label)}.click()`);
    },
    isOpen: async () => {
      const { targetInfos } = await chrome.cdp('Target.getTargets');
      return targetInfos.some((target) => target.targetId === targetId);
    },
    close: () => chrome.cdp('Target.closeTarget', { targetId }),
  };
}
