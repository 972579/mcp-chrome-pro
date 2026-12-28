/**
 * Updates of the extension. The bridge replaces the files, because an extension cannot change its
 * own; the part left to do here is to notice that and reload.
 */
import { PACKAGE_NAME, type UpdateInfo } from '@mcp-chrome-pro/protocol';
import { askBridge, linkState, type LinkState } from './bridge-link';
import { messageOf } from './errors';

/** Longer than the bridge gives npm, so that the bridge's own message arrives. */
const CHECK_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 150_000;

/** Progress and result of an update, for the popup. */
export interface UpdateState {
  phase: 'idle' | 'checking' | 'installing';
  /** Result of the last check, and when that was. */
  info?: UpdateInfo;
  checkedAt?: number;
  /** Tool calls that the update would cut off. Set when the user has to agree to that first. */
  running?: number;
  /** What went wrong, and in which step. */
  failed?: { step: 'check' | 'install'; reason: string };
  /**
   * Set when the bridge has another version than this extension and reloading did not help: whether
   * Chrome loaded the extension from the folder that the bridge keeps up to date.
   */
  managed?: boolean;
}

/** What the popup asks for. Every request is answered with a `PopupState`. */
export type PopupRequest =
  'link-state' | 'reconnect' | 'check-update' | { install: UpdateInfo; force: boolean };

/** Everything the popup shows. */
export interface PopupState extends LinkState {
  update: UpdateState;
}

let state: UpdateState = { phase: 'idle' };
let managed: boolean | undefined;

/**
 * Current state of updates.
 */
export function updateState(): UpdateState {
  return { ...state, managed };
}

/**
 * Read one of the extension's own files. Chrome reads the files of an unpacked extension from the
 * disk each time, so this shows what the extension would be after a reload.
 * @param name File name.
 * @returns The parsed content, or undefined when there is no such file.
 */
async function ownFile(name: string): Promise<{ version?: string } | undefined> {
  try {
    const response = await fetch(chrome.runtime.getURL(name), { cache: 'no-store' });
    return (await response.json()) as { version?: string };
  } catch {
    return undefined;
  }
}

/**
 * Reload the extension if its files were replaced by those of another version. To be called when
 * the bridge has connected: it replaces the files before, and no script is running then. Afterwards
 * both versions are the same, so this cannot go on forever, also when the extension was loaded from
 * a folder that the bridge does not know.
 */
export async function onBridgeReady(): Promise<void> {
  state = { phase: 'idle' };
  managed = undefined;
  const { version } = chrome.runtime.getManifest();
  const onDisk = await ownFile('manifest.json');
  if (onDisk?.version && onDisk.version !== version) return chrome.runtime.reload();
  if (linkState().status?.version === version) return;
  managed = (await ownFile('managed.json')) !== undefined;
}

/**
 * Ask for the newest version. The result is in `updateState`; does nothing while something is under
 * way.
 */
export async function checkForUpdate(): Promise<void> {
  if (state.phase !== 'idle') return;
  state = { phase: 'checking' };
  try {
    const info = await askBridge('checkUpdate', null, CHECK_TIMEOUT_MS);
    state = { phase: 'idle', info, checkedAt: Date.now() };
  } catch (error) {
    const reason = messageOf(error);
    // A bridge from before there were updates. This extension is newer, so there is a newer bridge.
    const latest = chrome.runtime.getManifest().version;
    const command = `npm install -g ${PACKAGE_NAME}@latest`;
    state = /unknown method/i.test(reason)
      ? { phase: 'idle', info: { latest, automatic: false, command } }
      : { phase: 'idle', failed: { step: 'check', reason } };
  }
}

/**
 * Install a version. When that worked, the bridge ends, the extension connects to the new one and
 * reloads itself in `onBridgeReady`. Does nothing while something is under way.
 * @param info Version to install, from a check.
 * @param force Whether the user agreed to cut off running tool calls. Without it nothing is
 *   installed while there are any, and `updateState` says how many.
 */
export async function installUpdate(info: UpdateInfo, force: boolean): Promise<void> {
  if (state.phase !== 'idle') return;
  state = { phase: 'installing', info };
  try {
    const params = { version: info.latest, force };
    const { running } = await askBridge('update', params, INSTALL_TIMEOUT_MS);
    // Otherwise the state stays as it is until the new bridge has connected.
    if (running) state = { phase: 'idle', info, running };
  } catch (error) {
    state = { phase: 'idle', info, failed: { step: 'install', reason: messageOf(error) } };
  }
}
