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

/** Where a snapshot goes from an element to its children, and what it does there in our build. */
const VISIT = `        if (!(child as Element | Text).assignedSlot)
          visit(ariaNode, child, parentElementVisible);`;
const VISIT_OR_SKIP = `        if (!(child as Element | Text).assignedSlot) {
          const instead = publicOptions.skip?.(child);
          if (instead === undefined) visit(ariaNode, child, parentElementVisible);
          else ariaNode.children.push(instead);
        }`;

/**
 * Adds the option `skip` to snapshots, see src/skip.ts. The vendored file itself stays as it is, so
 * that a new version of Playwright can replace it; the build fails when this no longer fits.
 */
export const snapshotSkipPlugin = {
  name: 'snapshot-skip',
  setup(build) {
    build.onLoad({ filter: /injected[\\/]src[\\/]ariaSnapshot\.ts$/ }, (args) => {
      const source = fs.readFileSync(args.path, 'utf8');
      if (source.split(VISIT).length !== 2)
        throw new Error('ariaSnapshot.ts has changed; adapt snapshotSkipPlugin');
      return { contents: source.replace(VISIT, VISIT_OR_SKIP), loader: 'ts' };
    });
  },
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
