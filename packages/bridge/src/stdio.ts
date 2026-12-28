/** stdio transport for MCP clients without HTTP support: a thin proxy to the running bridge. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { RUN_LIMITS, TOOLS } from '@mcp-chrome-pro/protocol';
import { version } from '../package.json';
import { loadConfig, readToken } from './config';

/** How long ending the session may delay the exit. */
const GOODBYE_MS = 500;

/**
 * Serve MCP on stdin/stdout until the client disconnects. The bridge is contacted on the first
 * call and again after it restarted, so Chrome may be started later than the client. When the
 * bridge requires a token, it is taken from the settings, so the client needs to know nothing about
 * it. Cancelled calls are cancelled in the bridge, too. At the end the session is closed, which
 * frees its tabs for other clients at once.
 */
export async function runStdio(): Promise<void> {
  const url = new URL(`http://127.0.0.1:${loadConfig().port}/mcp`);
  let client: Promise<Client> | undefined;
  let http: StreamableHTTPClientTransport | undefined;

  const connect = () => {
    client ??= (async () => {
      const next = new Client({ name: 'mcp-chrome-pro-stdio', version });
      const token = readToken();
      const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
      http = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
      await next.connect(http as Parameters<Client['connect']>[0]);
      return next;
    })();
    client.catch(() => (client = undefined));
    return client;
  };

  const server = new Server({ name: 'mcp-chrome-pro', version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const options = { timeout: RUN_LIMITS.queueMs + RUN_LIMITS.maxMs + 20_000, signal };
    try {
      return (await (await connect()).callTool(params, undefined, options)) as CallToolResult;
    } catch (error) {
      // The connection is fine, and nobody reads this answer.
      if (signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      // Only repeat calls that cannot have reached the page: lost sessions and outdated tokens.
      const cause = (error as { cause?: { code?: string } }).cause?.code;
      client = undefined;
      if (/session not found/i.test(message) || (error as { code?: unknown }).code === 401) {
        return (await (await connect()).callTool(params, undefined, options)) as CallToolResult;
      }
      const text =
        cause === 'ECONNREFUSED' || /ECONNREFUSED|fetch failed/i.test(message)
          ? 'Error: Chrome is not connected. Start Chrome with the MCP Chrome Pro extension, or run "mcp-chrome-pro doctor".'
          : `Error: ${message}`;
      return { content: [{ type: 'text', text }], isError: true };
    }
  });
  const transport = new StdioServerTransport();
  /** Close the session if there is one, and exit whether or not that works. */
  const leave = () => {
    setTimeout(() => process.exit(0), GOODBYE_MS);
    void Promise.resolve(http?.terminateSession())
      .catch(() => undefined)
      .then(() => process.exit(0));
  };
  transport.onclose = leave;
  process.stdin.on('end', leave);
  await server.connect(transport);
}
