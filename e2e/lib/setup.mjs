/** Shared setup of a test file: one site, one isolated Chrome, one MCP session. */
import { after, before } from 'node:test';
import { launch } from './chrome.mjs';
import { McpClient } from './mcp.mjs';
import { startSite } from './site.mjs';

/** Lets several copies of a test file run at the same time, to hunt for flaky tests. */
const PORT_OFFSET = Number(process.env.E2E_PORT_OFFSET ?? 0);

/**
 * Register start and stop hooks for a test file.
 * @param {number} port MCP port; every file needs its own because files run in parallel.
 * @param {object} [pages] Extra pages, see startSite.
 * @param {object} [options] More options for launch, e.g. `extensions`.
 * @returns {{port: number, site: any, chrome: any, mcp: McpClient, open: (path: string) => Promise<number>}}
 *   Filled in before the first test. `open` shows a page and returns its tab id.
 */
export function useBrowser(port, pages, options = {}) {
  const context = { port: port + PORT_OFFSET };
  before(async () => {
    context.site = await startSite(pages);
    context.chrome = await launch({ port: context.port, ...options });
    context.mcp = await new McpClient(context.port).connect();
    context.open = async (path) => {
      const { text, isError } = await context.mcp.call('tabs', {
        action: 'open',
        url: context.site.origin + path,
      });
      if (isError) throw new Error(text);
      return Number(/\[tab (\d+)\]/.exec(text)[1]);
    };
  });
  after(async () => {
    try {
      await context.chrome?.close();
    } finally {
      // An open server keeps the process alive, which would hide the error behind a timeout.
      context.site?.close();
    }
  });
  return context;
}
