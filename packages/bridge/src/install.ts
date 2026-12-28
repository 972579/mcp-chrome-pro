/** Registers the native messaging host with Chromium browsers, for the current user only. */
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXTENSION_ID, HOST_NAME } from '@mcp-chrome-pro/protocol';
import { removeExtension } from './extension-folder';
import { dataDir } from './paths';

interface Browser {
  name: string;
  /** Profile root on macOS and Linux; its presence means the browser is installed. */
  root?: string;
  /** Registry key on Windows. */
  registry?: string;
}

/**
 * Chromium browsers and where each one looks for native messaging hosts.
 * @param platform Operating system.
 * @param home Home directory.
 */
export function knownBrowsers(
  platform: NodeJS.Platform = process.platform,
  home = os.homedir(),
): Browser[] {
  if (platform === 'win32') {
    return [
      { name: 'Chrome', registry: 'HKCU\\Software\\Google\\Chrome' },
      { name: 'Edge', registry: 'HKCU\\Software\\Microsoft\\Edge' },
      { name: 'Chromium', registry: 'HKCU\\Software\\Chromium' },
      { name: 'Brave', registry: 'HKCU\\Software\\BraveSoftware\\Brave-Browser' },
    ];
  }
  const base =
    platform === 'darwin'
      ? path.join(home, 'Library/Application Support')
      : path.join(home, '.config');
  const names: [string, string, string][] = [
    ['Chrome', 'Google/Chrome', 'google-chrome'],
    ['Chrome Beta', 'Google/Chrome Beta', 'google-chrome-beta'],
    ['Edge', 'Microsoft Edge', 'microsoft-edge'],
    ['Chromium', 'Chromium', 'chromium'],
    ['Brave', 'BraveSoftware/Brave-Browser', 'BraveSoftware/Brave-Browser'],
    ['Arc', 'Arc/User Data', 'arc'],
  ];
  return names.map(([name, mac, linux]) => ({
    name,
    root: path.join(base, platform === 'darwin' ? mac : linux),
  }));
}

/**
 * Write the launcher Chrome starts. Chrome gives hosts a minimal environment, so the launcher
 * contains the absolute paths of this Node executable and of the installed package.
 * @param cliPath Path of this package's command line script.
 * @returns Path of the launcher.
 */
export function writeLauncher(cliPath: string): string {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const windows = process.platform === 'win32';
  const launcher = path.join(dataDir, windows ? 'host.bat' : 'host.sh');
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  const content = windows
    ? `@echo off\r\n"${process.execPath}" "${cliPath}" host %*\r\n`
    : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cliPath)} host "$@"\n`;
  fs.writeFileSync(launcher, content, { mode: 0o755 });
  fs.chmodSync(launcher, 0o755);
  return launcher;
}

/**
 * Content of the native messaging manifest.
 * @param launcher Path of the launcher.
 * @param extensionIds Extensions allowed to start the host.
 */
export function hostManifest(launcher: string, extensionIds: string[] = [EXTENSION_ID]): object {
  return {
    name: HOST_NAME,
    description: 'mcp-chrome-pro bridge',
    path: launcher,
    type: 'stdio',
    allowed_origins: extensionIds.map((id) => `chrome-extension://${id}/`),
  };
}

/**
 * Where a browser's manifest file lives.
 * @param browser Browser from knownBrowsers.
 */
export function manifestPath(browser: Browser): string {
  return browser.root
    ? path.join(browser.root, 'NativeMessagingHosts', `${HOST_NAME}.json`)
    : path.join(dataDir, `${HOST_NAME}.json`);
}

/**
 * Register the host with installed browsers.
 * @param cliPath Path of this package's command line script.
 * @param only Register with this browser only, by name; case is ignored.
 * @returns Names of the browsers it was registered with; throws for an unknown browser name.
 */
export function install(cliPath: string, only?: string): string[] {
  const browsers = knownBrowsers().filter(
    ({ name }) => !only || name.toLowerCase() === only.toLowerCase(),
  );
  if (!browsers.length) {
    const names = knownBrowsers().map(({ name }) => name);
    throw new Error(`Unknown browser "${only}". Use one of: ${names.join(', ')}`);
  }
  const manifest = JSON.stringify(hostManifest(writeLauncher(cliPath)), null, 2);
  const registered: string[] = [];
  for (const browser of browsers) {
    if (browser.root && !fs.existsSync(browser.root)) continue;
    const file = manifestPath(browser);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, manifest);
    if (browser.registry) {
      const key = `${browser.registry}\\NativeMessagingHosts\\${HOST_NAME}`;
      execFileSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', file, '/f'], {
        stdio: 'ignore',
      });
    }
    registered.push(browser.name);
  }
  return registered;
}

/**
 * Remove the registrations, the launcher and the extension's folder. Settings and saved files stay.
 * @returns Names of the browsers it was removed from.
 */
export function uninstall(): string[] {
  const removed: string[] = [];
  for (const browser of knownBrowsers()) {
    const file = manifestPath(browser);
    if (browser.registry) {
      try {
        execFileSync(
          'reg',
          ['delete', `${browser.registry}\\NativeMessagingHosts\\${HOST_NAME}`, '/f'],
          { stdio: 'ignore' },
        );
        removed.push(browser.name);
      } catch {
        // It was not registered with this browser.
      }
    } else if (fs.existsSync(file)) removed.push(browser.name);
    fs.rmSync(file, { force: true });
  }
  for (const name of ['host.sh', 'host.bat']) fs.rmSync(path.join(dataDir, name), { force: true });
  removeExtension();
  return removed;
}

/**
 * Show a folder in the file manager. The extension's folder is inside a hidden one, which file
 * dialogs do not list. Does nothing on Linux, where no command for this is always there.
 * @param folder Folder to show, selected in the one around it.
 */
export function showFolder(folder: string): void {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', ['-R', folder]]
      : process.platform === 'win32'
        ? ['explorer.exe', [`/select,${folder}`]]
        : [];
  if (!command) return;
  // Only a convenience: the path is printed, too.
  execFile(command, args, () => undefined);
}
