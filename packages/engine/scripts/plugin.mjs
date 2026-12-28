/**
 * esbuild settings for bundling the vendored Playwright sources.
 * Shared by the engine build, the extension build and the tests.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packages = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../vendor/playwright/packages',
);

/** Import aliases for the vendored files, usable by esbuild and Vite. */
export const playwrightAliases = {
  '@playwright-injected': path.join(packages, 'injected/src/injectedScript.ts'),
  '@playwright-isomorphic': path.join(packages, 'isomorphic'),
  '@isomorphic': path.join(packages, 'isomorphic'),
  '@injected': path.join(packages, 'injected/src'),
};

/** Loads `highlight.css?inline` as text; the highlighter is never shown, but it is imported. */
export const inlineCssPlugin = {
  name: 'inline-css',
  setup(build) {
    build.onResolve({ filter: /\.css\?inline$/ }, (args) => ({
      path: path.resolve(args.resolveDir, args.path.replace(/\?inline$/, '')),
      namespace: 'inline-css',
    }));
    build.onLoad({ filter: /.*/, namespace: 'inline-css' }, (args) => ({
      contents: fs.readFileSync(args.path, 'utf8'),
      loader: 'text',
    }));
  },
};
