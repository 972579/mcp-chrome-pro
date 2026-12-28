/** Decides what the popup shows for a connection state. Has no access to the page or to Chrome. */
import type { LinkState } from '../../background/bridge-link';
import type { Texts } from './texts';

/** Name the server gets in the clients; the same as the package, so it is easy to recognise. */
const SERVER_NAME = 'mcp-chrome-pro';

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
