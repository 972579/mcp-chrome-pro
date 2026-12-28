#!/usr/bin/env node
/** Command line entry point of the npm package. */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { version } from '../package.json';
import path from 'node:path';
import { createToken, loadConfig, parsePort, readToken, saveSettings } from './config';
import { askHealth, doctor } from './doctor';
import { syncExtension } from './extension-folder';
import { install, showFolder, uninstall } from './install';
import { extensionDir } from './paths';

const USAGE = `mcp-chrome-pro ${version}

  mcp-chrome-pro install                Register with every installed Chromium browser and
                                        put the extension into its folder
      --browser <name>                  only with this one, e.g. chrome or edge
      --port <n>                        and set the MCP port
      --upload-dir <folder>             and allow uploads from this folder, too; repeatable
  mcp-chrome-pro auth                   Show whether AI clients need a token, and which
  mcp-chrome-pro auth on                Require a token from AI clients
  mcp-chrome-pro auth off               Let every program on this computer connect
  mcp-chrome-pro doctor                 Check the installation
  mcp-chrome-pro stdio                  Serve MCP over stdio (for clients without HTTP support)
  mcp-chrome-pro uninstall              Remove the registration
`;

/**
 * Read the values of an option that may be given several times.
 * @param args Command line arguments.
 * @param name Option such as `--port`.
 * @returns One entry per use; undefined where the value is missing.
 */
function optionValues(args: string[], name: string): (string | undefined)[] {
  return args.flatMap((arg, i) => {
    if (arg !== name) return [];
    const value = args[i + 1];
    return [value?.startsWith('--') ? undefined : value];
  });
}

/**
 * Allow uploads from more folders. Takes effect at once, also in a running bridge.
 * @param folders Folders from the command line, relative ones from the current folder. Throws when
 *   one does not exist, and changes nothing then.
 */
function allowUploads(folders: (string | undefined)[]): void {
  const added = folders.map((folder) => {
    if (!folder) throw new Error('--upload-dir needs a folder');
    const absolute = path.resolve(folder);
    if (!fs.statSync(absolute, { throwIfNoEntry: false })?.isDirectory())
      throw new Error(`Not a folder: ${absolute}`);
    return absolute;
  });
  saveSettings({ uploadDirs: [...new Set([...loadConfig().uploadDirs, ...added])] });
}

/**
 * Put the extension into its folder and say how to load it, which only the user can do. The first
 * time the folder is also shown in the file manager, but not when a script runs the command.
 * Throws when the files cannot be written.
 */
function placeExtension(): void {
  const done = syncExtension();
  console.log(`Extension: ${extensionDir}`);
  console.log(
    '  Once per browser profile: open chrome://extensions, turn on "Developer mode", click "Load unpacked" and choose this folder. Updates then need one click in the extension\'s popup.',
  );
  if (process.platform === 'darwin')
    console.log('  To get to the folder in the file dialog, press Cmd+Shift+G and paste the path.');
  if (done === 'created' && process.stdout.isTTY) showFolder(extensionDir);
}

/**
 * Switch authentication on or off, or show how it is set. Writes the settings file, which a running
 * bridge follows at once.
 * @param action `on`, `off` or nothing. Switching on again keeps the token.
 * @returns Exit code.
 */
async function auth(action: string | undefined): Promise<number> {
  if (action !== undefined && action !== 'on' && action !== 'off') {
    console.error('Use: mcp-chrome-pro auth [on|off]');
    return 1;
  }
  if (action === 'on' && !readToken()) saveSettings({ token: createToken() });
  if (action === 'off') saveSettings({ token: undefined });
  const token = readToken();
  if (!token) {
    console.log('Authentication is off: every program on this computer can connect.');
    console.log('To require a token: mcp-chrome-pro auth on');
    return 0;
  }
  const { port } = loadConfig();
  console.log(`Authentication is on. Clients must send this header, also those already set up:

  Authorization: Bearer ${token}

Claude Code:
  claude mcp remove mcp-chrome-pro
  claude mcp add --transport http mcp-chrome-pro http://127.0.0.1:${port}/mcp --header "Authorization: Bearer ${token}"

The command "mcp-chrome-pro stdio" reads the token by itself. Keep the token secret.`);
  const health = await askHealth(port);
  if (health && !health.auth) {
    console.error(
      '\nNOT IN EFFECT YET: the running bridge was started by an older version. Restart Chrome.',
    );
    return 1;
  }
  return 0;
}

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
        saveSettings({ port });
      }
      const folders = optionValues(args, '--upload-dir');
      if (folders.length) allowUploads(folders);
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
      placeExtension();
      console.log(
        `Then add this MCP server to your client: http://127.0.0.1:${loadConfig().port}/mcp`,
      );
      console.log(
        readToken()
          ? 'Clients need the token. To see it: mcp-chrome-pro auth'
          : 'Every program on this computer can connect. To require a token: mcp-chrome-pro auth on',
      );
      return 0;
    }
    case 'auth':
      return auth(args[1]);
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
