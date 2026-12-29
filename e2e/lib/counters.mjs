/** Counts how often the extension goes into pages and talks to the debugger. */

/** Runs in the extension's worker: count from now on, in `counts`. */
function install() {
  const { sendCommand } = chrome.debugger;
  const { executeScript } = chrome.scripting;
  globalThis.counts = { executeScript: 0 };
  chrome.debugger.sendCommand = (...args) => {
    counts[args[1]] = (counts[args[1]] ?? 0) + 1;
    return Reflect.apply(sendCommand, chrome.debugger, args);
  };
  chrome.scripting.executeScript = (...args) => {
    counts.executeScript += 1;
    return Reflect.apply(executeScript, chrome.scripting, args);
  };
}

/**
 * Prepare counting in a browser started with `launch`.
 * @param {object} chrome The browser.
 * @returns {Promise<(step: () => Promise<any>) => Promise<{value: any, counts: Record<string, number>}>>}
 *   Runs a step and returns its result with the number of `executeScript` calls and of debugger
 *   commands by name.
 */
export async function countCalls(chrome) {
  const { targetInfos } = await chrome.cdp('Target.getTargets');
  const { targetId } = targetInfos.find(
    ({ type, url }) => type === 'service_worker' && url.includes(chrome.extensionId),
  );
  const { sessionId } = await chrome.cdp('Target.attachToTarget', { targetId, flatten: true });
  const inWorker = async (expression) => {
    const params = { expression, returnByValue: true };
    return (await chrome.cdp('Runtime.evaluate', params, sessionId)).result.value;
  };
  await inWorker(`(${install})()`);
  return async (step) => {
    await inWorker('globalThis.counts = { executeScript: 0 }');
    const value = await step();
    return { value, counts: await inWorker('counts') };
  };
}
