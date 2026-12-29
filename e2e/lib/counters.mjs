/** Counts how often the extension goes into pages and talks to the debugger. */
import { workerOf } from './worker.mjs';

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
  const inWorker = await workerOf(chrome);
  await inWorker(`(${install})()`);
  return async (step) => {
    await inWorker('globalThis.counts = { executeScript: 0 }');
    const value = await step();
    return { value, counts: await inWorker('counts') };
  };
}
