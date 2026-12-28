#!/usr/bin/env node
/** Command line entry point of the npm package. */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { version } from '../package.json';
import { loadConfig, parsePort } from './config';
import { doctor } from './doctor';
import { install, uninstall } from './install';
import { configPath } from './paths';

const USAGE = `mcp-chrome-pro ${version}

  mcp-chrome-pro install                Register with every installed Chromium browser
      --browser <name>                  only with this one, e.g. chrome or edge
      --port <n>                        and set the MCP port
  mcp-chrome-pro doctor                 Check the installation
  mcp-chrome-pro stdio                  Serve MCP over stdio (for clients without HTTP support)
  mcp-chrome-pro uninstall              Remove the registration
`;

/**
 * Run a command.
 * @param args Command line arguments.
 * @returns Exit code, or undefined for commands that keep running.
 */
async function main(args: string[]): Promise<number | undefined> {
  const cliPath = fs.realpathSync(fileURLToPath(import.meta.url));
  switch (args[0]) {
    case 'host':
      await (await import('./host')).runHost();
      return undefined;
    case 'stdio':
      await (await import('./stdio')).runStdio();
      return undefined;
    case 'install': {
      const flag = args.indexOf('--port');
      if (flag >= 0) {
        const port = parsePort(args[flag + 1]);
        if (!port) {
          console.error('--port needs a number between 1 and 65535');
          return 1;
        }
        let settings = {};
        if (fs.existsSync(configPath)) settings = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        fs.mkdirSync(new URL('.', `file://${configPath}`), { recursive: true });
        fs.writeFileSync(configPath, `${JSON.stringify({ ...settings, port }, null, 2)}\n`);
      }
      const only = args.indexOf('--browser');
      if (only >= 0 && !args[only + 1]) {
        console.error('--browser needs a name, e.g. chrome');
        return 1;
      }
      const browsers = install(cliPath, only >= 0 ? args[only + 1] : undefined);
      if (!browsers.length) {
        console.error('No Chromium browser was found for this user.');
        return 1;
      }
      console.log(`Registered with: ${browsers.join(', ')}`);
      console.log(
        `Load the extension, then add this MCP server to your client: http://127.0.0.1:${loadConfig().port}/mcp`,
      );
      return 0;
    }
    case 'uninstall':
      console.log(`Removed from: ${uninstall().join(', ') || 'nothing was registered'}`);
      return 0;
    case 'doctor':
      return doctor();
    case '--version':
    case '-v':
      console.log(version);
      return 0;
    default:
      console.log(USAGE);
      return args.length && !['help', '--help', '-h'].includes(args[0]) ? 1 : 0;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== undefined) process.exitCode = code;
  },
  (error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  },
);
