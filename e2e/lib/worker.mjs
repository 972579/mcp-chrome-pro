/** Runs code in the extension's service worker, to look at or to change what no tool shows. */

/**
 * Connect to the service worker of a browser started with `launch`.
 * @param {object} chrome The browser.
 * @returns {Promise<(expression: string) => Promise<any>>} Evaluates an expression there and returns
 *   its value; promises are awaited.
 */
export async function workerOf(chrome) {
  const { targetInfos } = await chrome.cdp('Target.getTargets');
  const { targetId } = targetInfos.find(
    ({ type, url }) => type === 'service_worker' && url.includes(chrome.extensionId),
  );
  const { sessionId } = await chrome.cdp('Target.attachToTarget', { targetId, flatten: true });
  return async (expression) => {
    const params = { expression, returnByValue: true, awaitPromise: true };
    const { result, exceptionDetails } = await chrome.cdp('Runtime.evaluate', params, sessionId);
    if (exceptionDetails) throw new Error(result.description);
    return result.value;
  };
}
