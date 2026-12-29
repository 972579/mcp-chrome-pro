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

/** What is different in our build of ariaSnapshot.ts. */
const SNAPSHOT_CHANGES = [
  [VISIT, VISIT_OR_SKIP],
  // Numbers of refs go on in the next document, see `takeAria` in src/engine.ts.
  ['let lastRef = 0;', 'export const refCounter = { last: 0 };'],
  ["+ 'e' + (++lastRef)", "+ 'e' + (++refCounter.last)"],
];

/**
 * Adds the option `skip` to snapshots, see src/skip.ts, and gives access to the number of the last
 * ref. The vendored file itself stays as it is, so that a new version of Playwright can replace it;
 * the build fails when this no longer fits.
 */
export const snapshotPlugin = {
  name: 'snapshot',
  setup(build) {
    build.onLoad({ filter: /injected[\\/]src[\\/]ariaSnapshot\.ts$/ }, (args) => {
      let contents = fs.readFileSync(args.path, 'utf8');
      for (const [theirs, ours] of SNAPSHOT_CHANGES) {
        if (contents.split(theirs).length !== 2)
          throw new Error('ariaSnapshot.ts has changed; adapt snapshotPlugin');
        contents = contents.replace(theirs, () => ours);
      }
      return { contents, loader: 'ts' };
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
