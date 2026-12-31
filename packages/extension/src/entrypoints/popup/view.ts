/** Decides what the popup shows for a connection state. Has no access to the page or to Chrome. */
import { isNewer, PACKAGE_NAME } from '@mcp-chrome-pro/protocol';
import type { LinkState } from '../../background/bridge-link';
import type { PopupState } from '../../background/updater';
import type { Texts } from './texts';

/** Name the server gets in the clients; the same as the package, so it is easy to recognise. */
const SERVER_NAME = PACKAGE_NAME;

/** Something to copy, with a short name. */
export interface Snippet {
  label: string;
  code: string;
}

export interface View {
  tone: 'ready' | 'waiting' | 'warning' | 'problem';
  title: string;
  text: string;
  /** MCP address and how to add it to each client; only while clients can connect. */
  address?: string;
  clients?: Snippet[];
  /** What the user can do about a problem, in order. */
  steps?: Snippet[];
  /** Original error message, for problems without an explanation of their own. */
  detail?: string;
  /** Whether trying again right away can help. */
  canReconnect: boolean;
}

/**
 * Commands and settings that add the server to the usual clients, always as `SERVER_NAME`.
 * @param address MCP address.
 * @param token Token the clients must send, if authentication is on.
 * @param texts Texts in the user's language.
 * @returns One snippet per client.
 */
function clientSnippets(address: string, token: string | undefined, texts: Texts): Snippet[] {
  const authorization = `Bearer ${token}`;
  const server = {
    type: 'http',
    url: address,
    ...(token ? { headers: { Authorization: authorization } } : {}),
  };
  const claude = `claude mcp add --transport http ${SERVER_NAME} ${address}`;
  return [
    {
      label: 'Claude Code',
      code: token ? `${claude} --header "Authorization: ${authorization}"` : claude,
    },
    {
      label: 'Codex',
      // Codex takes tokens from environment variables only; the stdio command finds it by itself.
      code: token
        ? `codex mcp add ${SERVER_NAME} -- ${SERVER_NAME} stdio`
        : `codex mcp add ${SERVER_NAME} --url ${address}`,
    },
    {
      label: texts.otherClient,
      code: JSON.stringify({ mcpServers: { [SERVER_NAME]: server } }, null, 2),
    },
  ];
}

/**
 * Describe a connection state for the user.
 * @param state State from the background worker.
 * @param texts Texts in the user's language.
 * @returns What to show.
 */
export function viewOf({ connected, status, error }: LinkState, texts: Texts): View {
  if (connected && status?.listening) {
    const address = `http://127.0.0.1:${status.port}/mcp`;
    return {
      tone: 'ready',
      title: texts.ready,
      text: status.token ? texts.readyTokenText : texts.readyText,
      address,
      clients: clientSnippets(address, status.token, texts),
      canReconnect: false,
    };
  }
  if (connected && status) {
    const taken = /in use/i.test(error ?? '');
    // Any other free port will do; staying close to the current one makes it easy to recognise.
    const command = `mcp-chrome-pro install --port ${status.port + 1}`;
    return {
      tone: 'warning',
      title: taken ? texts.portTaken : texts.serverDown,
      text: taken ? texts.portTakenText(status.port) : texts.serverDownText,
      steps: taken
        ? [{ label: texts.otherPortStep, code: command }]
        : [{ label: texts.checkStep, code: 'mcp-chrome-pro doctor' }],
      detail: taken ? undefined : error,
      canReconnect: false,
    };
  }
  // Without an error the first attempt is still under way.
  if (!error) {
    return {
      tone: 'waiting',
      title: texts.connecting,
      text: texts.connectingText,
      canReconnect: false,
    };
  }
  if (/host not found/i.test(error)) {
    return {
      tone: 'warning',
      title: texts.notInstalled,
      text: texts.notInstalledText,
      steps: [
        { label: texts.installStep, code: 'npm install -g mcp-chrome-pro' },
        { label: texts.registerStep, code: 'mcp-chrome-pro install' },
      ],
      canReconnect: true,
    };
  }
  return {
    tone: 'problem',
    title: texts.noAnswer,
    text: texts.noAnswerText,
    steps: [{ label: texts.checkStep, code: 'mcp-chrome-pro doctor' }],
    detail: error,
    canReconnect: true,
  };
}

/** What the popup shows about updates, below everything else. */
export interface UpdateView {
  text: string;
  /** Main points of the new version, while the user decides about it. */
  notes?: string[];
  /** Installs the version; with `force` also while scripts are running. */
  button?: { label: string; force: boolean };
  /** What the user has to do when the button cannot do it. */
  steps?: Snippet[];
  /** Original error message. */
  detail?: string;
  /** Set when there is nothing to do about it, so that everything else stays as it is. */
  isMinor?: boolean;
}

/**
 * Describe updates for the user.
 * @param state State from the background worker; `info` may come from an earlier check.
 * @param own Version of this extension.
 * @param asked Whether the user pressed the button for a check. The daily check fails silently,
 *   for example without a network, because nobody waits for its result.
 * @param texts Texts in the user's language.
 * @returns What to show, or undefined when there is nothing to say.
 */
export function updateViewOf(
  { connected, status, update }: PopupState,
  own: string,
  asked: boolean,
  texts: Texts,
): UpdateView | undefined {
  if (!connected || !status) return undefined;
  const { phase, info, running, failed, managed } = update;
  if (phase === 'installing') return { text: texts.installing };
  if (running) {
    return {
      text: texts.updateInterrupts(running),
      button: { label: texts.updateAnyway, force: true },
    };
  }
  const byHand = (command: string): Snippet[] => [
    { label: texts.updateStep, code: command },
    { label: texts.applyStep, code: `${PACKAGE_NAME} install` },
  ];
  if (failed?.step === 'install' && info)
    return { text: texts.updateFailed, detail: failed.reason, steps: byHand(info.command) };
  // The bridge is new already, but Chrome loads the extension from files that nobody replaces.
  if (managed !== undefined && status.extensionDir && isNewer(status.version, own)) {
    return managed
      ? {
          text: texts.notReplaced,
          steps: [{ label: texts.checkStep, code: `${PACKAGE_NAME} doctor` }],
        }
      : {
          text: texts.otherFolder(status.version),
          steps: [{ label: texts.loadStep, code: status.extensionDir }],
        };
  }
  if (info && isNewer(info.latest, status.version)) {
    const offer = {
      text: texts.updateAvailable(info.latest),
      notes: info.notes?.[texts.language],
    };
    return info.automatic
      ? { ...offer, button: { label: texts.updateNow(info.latest), force: false } }
      : { ...offer, steps: byHand(info.command) };
  }
  if (asked && failed) return { text: texts.checkFailed, detail: failed.reason, isMinor: true };
  return undefined;
}
