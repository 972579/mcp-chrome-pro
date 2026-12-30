# mcp-chrome-pro

An MCP server that lets AI clients work in the Chrome tabs the user already has open, with their sign-ins. It offers four tools: `run`, `snapshot`, `screenshot` and `tabs`.

This file is for everyone who works on the project, people and coding agents alike. `README.md` and `docs/guide.md` describe the product; this describes how it is built, tested and released.

The repository is public. Keep personal data, accounts, tokens, internal addresses and absolute paths of your computer out of code, commits and release notes.

## Structure

```
AI client ── MCP ──> bridge (Node.js) ── native messaging ──> extension
                                                                ├─ sandbox: runs the scripts, without network or extension permissions
                                                                ├─ engine: inside the page; finds elements, checks them, takes snapshots
                                                                └─ background: debugger protocol, real input, screenshots, network
```

A pnpm monorepo, built in the order engine → protocol → extension → bridge.

| Folder               | Content                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/engine`    | Engine inside the page, based on the sources of Playwright and Chrome DevTools in `vendor/`                                                                  |
| `packages/protocol`  | Tool definitions (`tools.ts`), messages between bridge and extension, comparison of versions                                                                 |
| `packages/extension` | The extension: `src/background` (service worker), `src/sandbox` (API of the scripts), `src/entrypoints/popup`                                                |
| `packages/bridge`    | The npm package, with the built extension inside. Its `README.md`, `LICENSE` and `THIRD_PARTY_NOTICES.md` are made by the build; change the ones in the root |
| `tests`              | Unit tests (vitest); `chrome-stub.ts` stands in for the extension APIs                                                                                       |
| `e2e`                | End-to-end tests (`node --test`) in a real Chrome with a temporary profile; helpers are in `e2e/lib`                                                         |
| `docs`               | The guide for users, in English and Chinese                                                                                                                  |
| `release`            | Files for a release, not in git                                                                                                                              |

Most source files begin with a comment that says what they are for. Read it first.

**Building the repository does not change the Chrome you use every day.** That one runs the installed npm package, with the extension in `~/.mcp-chrome-pro/extension`. A fix reaches it with a release or a local installation, see the end of [Release](#release).

## Development

```bash
pnpm install
pnpm build          # needed before test:e2e, which tests the built files
pnpm typecheck
pnpm test           # unit tests
pnpm format:check   # also checks Markdown; pnpm format repairs it
pnpm test:e2e       # about a minute; run nothing heavy at the same time
pnpm test:soak      # does things at random and looks for what is left behind
```

- CI runs `format:check`, `build`, `typecheck`, `test` and `test:e2e`. All of them have to pass before a commit.
- One file or one test: `node --test --test-timeout=60000 --test-name-pattern="words" e2e/tests/interact.test.mjs`
- `coexist`, `copy-leaves`, `copy-stays` and `cold` are complete only with a visible window: `HEADED=1 node --test --test-timeout=60000 e2e/tests/{coexist,copy-leaves,copy-stays,cold}.test.mjs`
- `E2E_PORT_OFFSET=300` lets several copies of a test file run at the same time, to hunt for flaky tests.
- A new end-to-end file needs a port that no other one uses, see `useBrowser(port, …)` in the others.
- After changes that may cost time, compare with an older build: `node e2e/perf.mjs --base <folder>`. The folder holds the `bridge` (`dist` and `package.json`) and the `extension` of that build.

## Code

- Strict TypeScript, formatted by Prettier. Names, comments, commit messages and texts are in plain English.
- Every new or changed function has a JSDoc comment: what it does, its side effects, each parameter, what it returns, and the rules or assumptions it relies on. Comments give intent and reasons and do not repeat the code.
- A bug fix comes with a regression test that fails before the change and passes after it.
- Change only what the task is about. Report other problems that you find, and fix them separately.
- Do not edit `packages/engine/vendor/`. Update it with `pnpm vendor:playwright [tag]` or `pnpm vendor:devtools`; patches belong in `packages/engine/scripts/plugin.mjs`.
- `README.md` has only what the product is, what makes it special and how to start. How it behaves in detail and its settings are in `docs/guide.md`. Keep both in step with their Chinese versions. The popup's texts are in `popup/texts.ts`, in English and Chinese.

Rules that are easy to miss:

- **Tool descriptions have a budget**, checked in `tests/protocol.test.ts`, because clients may send them with every request. Details belong in `sandbox/help.ts`, which `page.help()` returns.
- **Format of a result:** the tab, notes and console output come first, then the value after `=> `. Programs look for that, so notes must not contain `=> `.
- **Every call ends within a minute, for every client.** Many give up after 60 seconds, and neither heartbeats nor progress messages change that for all of them. Whatever may take longer has to go on without the call, see `background/running-scripts.ts`. Do not rely on what one client does. Do not add `structuredContent` to results: Claude Code and Codex then show the model only that, and not the text.
- **Errors are written for the model:** what happened, which steps were done, and what to do next. A clear error is better than acting on the wrong element or page by a guess.
- **The engine does not poll with timers**, because Chrome slows them down in background tabs. The service worker does the waiting, see `background/clock.ts`.
- **A script leaves nothing behind:** listeners, routes, emulated window sizes and debugger connections end with it, also when it is cancelled or its client disconnects. It may outlast a call, but not for longer than a minute without another one that waits for it.
- **Several clients work at the same time.** Scripts on the same tab take turns, and none may affect the tabs, refs or default tab of another client.
- **Security:** only the user can start an update, in the popup; no tool may. What pages and npm return is untrusted and shown as text only. The private key of the extension never goes into git.

## Git

- One commit does one thing. Titles are `fix: …`, `feat: …`, `perf: …`, `test: …` or `docs: …` with a short sentence in lower case about the behaviour that changes; a few sentences below give the reason.
- Coding agents commit, push and publish only when the maintainer asks for it, and each of these needs its own yes. They do not overwrite or revert changes that are not theirs.

## Release

Only for maintainers, or when a maintainer asks for it. Raise the patch number for fixes and the minor number for larger features. `X.Y.Z` stands for the new version.

1. **Start clean:** on `master`, nothing uncommitted, and not behind `origin/master` after `git fetch`.

2. **Write the notes for the popup:** `releaseNotes` in `packages/bridge/package.json`, with `version`, `en` and `zh`. Up to four lines of 100 characters in each language, the same number in both, and only what users notice. The popup of older versions shows them with the update. `pnpm release` refuses notes for another version.

3. **Set the version** in all five `package.json` files:

   ```bash
   perl -pi -e 's/^  "version": "[^"]+"/  "version": "X.Y.Z"/' package.json packages/*/package.json
   ```

4. **Build and test:** `pnpm release` builds everything and puts the npm package (`.tgz`) and the extension (`.zip`) into `release/`. Run all checks on this build: types, unit tests, format, end-to-end tests, and the four files that need a visible window.

5. **Commit and push:** `release: X.Y.Z`, then `git push origin master`, and wait for CI. If it fails, fix that in a commit of its own and go back to step 4. Do not publish before CI has passed.

6. **Publish to npm.** This needs two-factor authentication, so a person has to do it. Agents prepare the command and never ask for codes or tokens. `npm whoami --registry https://registry.npmjs.org/` shows whether you are signed in, `npm login --registry https://registry.npmjs.org/` signs you in.

   ```bash
   npm publish ./release/mcp-chrome-pro-X.Y.Z.tgz --access public --registry https://registry.npmjs.org/
   ```

   Always name the registry, because your default one may be a mirror.

7. **Check npm.** After `+ mcp-chrome-pro@X.Y.Z` it can take some minutes until the version is there. Compare the version, the notes and the checksum:

   ```bash
   npm view mcp-chrome-pro@latest version releaseNotes dist.shasum --json --prefer-online --registry https://registry.npmjs.org/
   shasum release/mcp-chrome-pro-X.Y.Z.tgz
   ```

8. **Tag it and create the GitHub release**, once the version is on npm. Attach only the extension:

   ```bash
   git tag vX.Y.Z && git push origin vX.Y.Z
   gh release create vX.Y.Z release/mcp-chrome-pro-extension-X.Y.Z.zip --verify-tag --title "mcp-chrome-pro vX.Y.Z" --notes-file <file> --latest
   ```

   Follow the text of the last release (`gh release view`): a short summary, then **New**, **Fixed**, **Good to know**, and the **Update** section, which stays the same.

9. **Update your own Chrome:** click the extension's icon, then **Check for updates** and **Update**. This stops running scripts.

A version on npm cannot be published again. If something is wrong with it, release the next patch version.

To try a build before it is released, run `npm install -g ./release/mcp-chrome-pro-X.Y.Z.tgz && mcp-chrome-pro install`. This replaces the version you are using.
