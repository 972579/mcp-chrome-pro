import { defineConfig } from 'wxt';
import { EXTENSION_PUBLIC_KEY } from '../protocol/src/identity';
import { playwrightAliases } from '../engine/scripts/plugin.mjs';
import { version } from './package.json';

export default defineConfig({
  srcDir: 'src',
  publicDir: 'public',
  outDir: '.output',
  imports: false,
  manifest: {
    // Must differ from every other extension that uses the debugger, above all from the old
    // "mcp-chrome-pro": Chrome shows one debugging bar per text and drops the connection of a
    // second extension with the same name.
    name: 'MCP Chrome Pro',
    description: 'Lets AI assistants work in the Chrome tabs you already have open.',
    version,
    key: EXTENSION_PUBLIC_KEY,
    minimum_chrome_version: '120',
    permissions: [
      'debugger',
      'downloads',
      'nativeMessaging',
      'offscreen',
      'scripting',
      'tabs',
      'webNavigation',
    ],
    host_permissions: ['<all_urls>'],
    action: { default_title: 'MCP Chrome Pro' },
    sandbox: { pages: ['sandbox.html'] },
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'self'",
      // Scripts may use eval, but have no network and no access to the extension.
      sandbox:
        "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:",
    },
  },
  vite: () => ({
    resolve: { alias: playwrightAliases },
    build: { target: 'chrome120', minify: false },
  }),
});
