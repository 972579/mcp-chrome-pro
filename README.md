# mcp-chrome-pro

[中文](https://github.com/972579/mcp-chrome-pro/blob/master/README_zh.md)

An MCP server that lets AI assistants work in the Chrome tabs you already have open.

- **Your tabs, as they are.** It uses the open tab that shows the page, with your sign-ins. If there is none, it opens one in the background. No tab groups, no stolen focus.
- **Many steps per call.** The assistant writes a short script with Playwright's API: locate, act, wait, read, loop. One call replaces a dozen.
- **Any MCP client, several at once.** Each one works in its own tabs. A script that takes longer than a client waits goes on, and the next call gets its result.
- **For web development, too.** It finds the rule that makes a page look wrong, tries changes on the open page, and checks the source afterwards.
- **Small.** Four tools, about 1,800 tokens of definitions. The extension is about 210 KB.
- **Local.** Everything runs on your machine. The server listens on 127.0.0.1, refuses requests from web pages, and can require a token.

## Install

You need Node.js 20 or later and Chrome 120 or later (or another Chromium browser).

1. Install the bridge. It brings the extension with it:

   ```bash
   npm install -g mcp-chrome-pro
   mcp-chrome-pro install
   ```

2. Load the extension. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the folder `~/.mcp-chrome-pro/extension`. File dialogs hide this folder: on a Mac press ⌘⇧G and paste the path. Chrome leaves this step to you, once per browser profile.

3. Add the server to your AI client:

   ```bash
   claude mcp add --transport http mcp-chrome-pro http://127.0.0.1:12307/mcp
   ```

   Other clients: use the address `http://127.0.0.1:12307/mcp`, or the command `mcp-chrome-pro stdio` if they only support stdio.

Click the extension's icon to see whether it is connected and to copy these settings. If something does not work, run `mcp-chrome-pro doctor`.

To update, click the extension's icon and press **Update**. Only you can do that, an assistant cannot. Leave Developer mode on, because Chrome disables the extension without it. See [Updating](https://github.com/972579/mcp-chrome-pro/blob/master/docs/guide.md#updating) for updates by hand.

## Tools

| Tool         | Purpose                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------- |
| `run`        | Run a script against a tab                                                               |
| `snapshot`   | Read a page as an accessibility tree with element refs; repeated, only what changed      |
| `screenshot` | Capture the viewport, the full page or one element; optionally with refs on all controls |
| `tabs`       | List, open, close and activate tabs                                                      |

A script sees `page`, `tabs`, `state` (kept between calls) and `console`:

```js
await page.getByLabel('Email').fill('ann@example.com');
await page.getByRole('button', { name: 'Search' }).click();
const rows = await page.locator('table tr').allInnerTexts();
return rows.filter((row) => row.includes('overdue'));
```

Steps that load data can wait for exactly that response:

```js
const response = await page.waitForResponse('/api/search', () => page.click('#search'));
return response.json().total;
```

It covers navigation, locators, mouse, keyboard, iframes (cross-origin too), shadow DOM, dialogs, popups, uploads, downloads and page events. For web development there are console messages, network recording, requests with the page's cookies, performance traces and GIF recordings. `page.help()` lists the details, and Playwright methods that do not exist here say what to use instead.

Passwords, codes and captchas stay with you: `page.handoff('Sign in, then press Done')` shows the message in the tab and waits until you press **Done**.

### Working on a page's styles

The assistant finds out why something looks wrong, tries changes on the open page until they are right, and then checks that the source really does the same. This works with every framework, because it relies only on what the browser itself knows, and on source maps.

```js
await page.measure('.toolbar > *');
// a row with gaps of 8, 8, 12px; b → button: 12px to the right; middles in line …
await page.inspect('.card', { props: ['margin'] });
// margin-top: 0px ← .box .card { margin-top: 0 !important } (src/card.scss:3); overrides .card { margin: 20px } (src/card.scss:2)
await page.css.preview('.box .card', { marginTop: '8px !important', borderRadius: 12 });
await page.css.export();
// .box .card { margin-top: 8px !important; /* replaces .box .card { margin-top: 0 !important } (src/card.scss:3) */ …
await page.css.verify(); // after the source was changed: { ok: true, checked: 2 }
```

It can also show several versions in one picture, find what makes a page too wide or covers a control, compare how the page looks before and after, and emulate a phone. See [the functions](https://github.com/972579/mcp-chrome-pro/blob/master/docs/guide.md#functions-for-a-pages-styles).

## Speed

Median of 9 runs, with the same script in the same browser (macOS, headless Chrome 159, local test pages), against Playwriter 0.15.1:

| Task                                  | mcp-chrome-pro | Playwriter |
| ------------------------------------- | -------------- | ---------- |
| Fill 10 fields and submit             | 181 ms         | 528 ms     |
| Read 200 rows over 10 pages           | 289 ms         | 969 ms     |
| Run 5 queries against a 300 ms API    | 1577 ms        | 2024 ms    |
| Snapshot of a page with 1800 elements | 60 ms          | 470 ms     |

Each tool is measured through its own interface. Playwriter's times include starting its command line program, about 120 ms per call. The snapshots differ in content: mcp-chrome-pro shortens long lists. These are execution times only; in real use, most of the time goes to the model's thinking. Run it yourself with `pnpm bench`.

## How it works

```
AI client ── MCP ──> bridge (Node.js) ── native messaging ──> extension
                                                                ├─ sandboxed worker: runs the script
                                                                ├─ page engine: selectors, waiting, snapshots
                                                                └─ debugger: real input, screenshots, logs
```

Scripts run inside the extension, next to the page, so a step does not travel between processes. The page engine is Playwright's own, built from its source. While the assistant works, Chrome shows its "is debugging this browser" bar; it goes away about 15 seconds later. If another tool is already debugging the tab, simulated input is used instead.

## Security

An assistant connected to this server can do in your browser what you can do. Use it with clients you trust, and remember that text on a web page can try to mislead the model.

- Scripts run in a sandbox without network access or extension permissions. They act only through the page API.
- The server accepts local clients only and refuses requests from web pages. By default every program on this computer can connect; `mcp-chrome-pro auth on` lets in only clients that [have a token](https://github.com/972579/mcp-chrome-pro/blob/master/docs/guide.md#requiring-a-token).
- Local files (`file://`) and extension pages can be neither opened nor read, also in tabs you opened yourself. To work on a local page, serve it over `http://localhost`.
- Files are uploaded only from folders that you allowed, and saved data never replaces an existing file.
- Network recordings hide passwords, tokens and cookies by the names of their fields. A script can still read whatever the page can.

## More

The [guide](https://github.com/972579/mcp-chrome-pro/blob/master/docs/guide.md) explains which tab is used, how several assistants share the browser, what happens to scripts that take long, and all settings. How to build, test and release the project is in [CLAUDE.md](https://github.com/972579/mcp-chrome-pro/blob/master/CLAUDE.md).

## Community

Questions, ideas and experiences are welcome on [LINUX DO](https://linux.do), and bugs in the [issues](https://github.com/972579/mcp-chrome-pro/issues).

## License

[MIT](https://github.com/972579/mcp-chrome-pro/blob/master/LICENSE). Includes code from Playwright (Apache-2.0) and Chrome DevTools (BSD-3-Clause).
