/**
 * Main script of the sandboxed page. Runs each MCP session's scripts in its own worker, because a
 * worker can be terminated even when a script loops forever; an iframe shares its process with
 * other sandboxed iframes and cannot. Everything else is message forwarding.
 */
import type { ToSandbox } from '../background/script-runner';

const runtimeUrl = URL.createObjectURL(
  new Blob([document.getElementById('runtime')!.textContent!], { type: 'text/javascript' }),
);
const workers = new Map<string, Worker>();
/** Started in advance, so the first script of a session does not wait for a worker. */
let spare = new Worker(runtimeUrl);

/**
 * Get the worker of a session, taking the spare one for a new session.
 * @param session MCP session id.
 */
function workerFor(session: string): Worker {
  let worker = workers.get(session);
  if (!worker) {
    worker = spare;
    spare = new Worker(runtimeUrl);
    workers.set(session, worker);
    // The session comes from this closure, so a script cannot speak for another session.
    worker.onmessage = (event) => parent.postMessage({ ...event.data, session }, '*');
  }
  return worker;
}

addEventListener('message', (event) => {
  if (event.source !== parent) return;
  const message = event.data as ToSandbox;
  if (message.type === 'kill') {
    workers.get(message.session)?.terminate();
    workers.delete(message.session);
  } else if (message.type === 'run') workerFor(message.session).postMessage(message);
  // Answers can come after the session has ended. They must not start a worker that nobody ends.
  else workers.get(message.session)?.postMessage(message);
});
parent.postMessage('ready', '*');
