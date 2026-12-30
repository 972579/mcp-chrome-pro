# mcp-chrome-pro

[中文](https://github.com/972579/mcp-chrome-pro/blob/master/README_zh.md)

An MCP server that lets AI assistants work in the Chrome tabs you already have open.

- **Your tabs, as they are.** It uses the open tab that shows the page, with your sign-ins. If there is none, it opens one in the background. No tab groups, no stolen focus.
- **Many steps per call.** The assistant writes a short script with Playwright's API: locate, act, wait, read, loop. One call replaces a dozen.
- **Small.** Four tools, about 1,700 tokens of definitions. The extension is about 210 KB.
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

### Updating

Click the extension's icon. When there is a new version, the popup says in a few lines what is new. Press **Update**: this updates the bridge and the extension and reloads both. Leave Developer mode on, because Chrome disables the extension without it. Only you can start an update, an assistant cannot.

- When you open the popup, it asks npm for the newest version, at most once a day. **Check for updates** asks again. It uses the registry your npm is set up for; nothing about you or your tabs is sent.
- When the bridge cannot update itself, for example because npm needs administrator rights or you installed it with pnpm, the popup shows the commands to run instead.
- **From 0.1.2 or earlier**, update by hand one last time: run the two commands of step 1, restart Chrome, and load the extension from the folder in step 2. It takes the place of the old one, and you can delete the folder you unzipped.

Releases still contain the extension as a zip file. Loaded from there, it does not update.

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

Playwright's assertions wait until they hold, and routes answer requests in place of the server:

```js
await page.route('**/api/orders', (route) => route.fulfill({ json: [] }));
await page.reload();
await expect(page.getByText('No orders yet')).toBeVisible();
```

Data that is too much for an answer goes into a file, and several tabs can be worked on at the same time:

```js
const read = async (url) => {
  const tab = await tabs.open(url, { newTab: true });
  try {
    return await tab.locator('table tr').allInnerTexts();
  } finally {
    await tab.close();
  }
};
const rows = (await Promise.all(urls.map(read))).flat();
return await page.save('orders.csv', rows); // {path, bytes}
```

It covers navigation, locators, mouse, keyboard, iframes (cross-origin too), shadow DOM, dialogs, popups, uploads, downloads and page events. `page.markdown()` reads an article without menus and forms. For web development there are console messages, network recording, requests with the page's cookies, performance traces and GIF recordings. `page.help()` lists the details, and Playwright methods that do not exist here say what to use instead.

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

- `inspect` names the rule that decides about each property, its file and line, the rules it overrides, and why a declaration has no effect. It follows CSS variables and looks at `:hover` and `::before`, too. In development builds of Vue, and of React up to 18, it also names the file of the component.
- `css.preview` leaves the page's own styles alone and works where the page forbids others. It says what changed, also in size, and what every declaration without effect lacks. A new value replaces the earlier one; `css.undo()` takes the last step back.
- `css.variants` shows several versions in one picture, so that you can choose.
- `css.export` returns what is left, with the rule to change and its place in the source. `css.verify` compares the page's own styles with it afterwards, also after a reload.
- `measure` gives gaps and alignment, `css.compare` lists in what two elements differ, also in two tabs.
- `layout` finds what makes a page wider than the window, covered controls, texts that are cut or lie on each other, elements that stick out or were squeezed, and distorted images, in several window sizes if you like.
- `visual.mark` and `visual.diff` compare how the page looks, with an image of before and after.
- `setViewportSize({ width: 390, height: 844, mobile: true })` emulates a phone until the script ends.

While styles are being tried out, Chrome's debugging bar stays for a minute after the last step instead of ten seconds, so that the page does not jump between two steps.

### Steps that involve you

- `page.handoff('Sign in, then press Done')` brings the tab to the front, shows the message there and waits until you press **Done**. Passwords, codes and captchas stay with you.
- `page.pickElement()` asks you to click an element, also in an iframe.

### Scripts that take long

Many assistants give up a tool call after 60 seconds, whatever happens meanwhile. So no call takes longer than 45 seconds here. A script that is not done by then goes on, and the assistant is told what it is doing: the step it is in, the requests that the page is waiting for, and what it has done so far. With the next call the assistant waits further (`resume`) or ends the script (`stop`). Nothing is sent or clicked a second time for that.

When no call waits for a script for a minute, it is stopped, for example because you have ended the conversation. If your assistant gives up earlier than after 60 seconds, set a shorter `callSeconds`, see [Settings](#settings). That is about scripts; opening a page can take longer.

How long a script may run in all is up to the assistant: 30 seconds unless it asks for more, and at most five minutes. A script can only be waited for in the same MCP session, so this does not work with a client that opens a new one for every call.

### Stopping a script

When you cancel a call in your AI client, or close the client, its script stops at once. A script that was still waiting for its turn does not start. If a long script goes on between two calls, **Cancel** on Chrome's debugging bar stops it at once.

### Which tab is used

1. The tab the assistant names: an id, `"active"` for the one you are looking at, or part of its title or address.
2. The open tab with the same address.
3. An open tab with the same page but another query or anchor; it is navigated. In apps that route with `#/…`, every route counts as a page of its own.
4. A new background tab.

Rules 2 and 3 skip tabs that another client is using, see below.

Reading a background tab does not disturb it. The page is told that it is in focus only when a script acts or waits.

A running script stays on its tab when you switch to another one. If the tab is closed, the call fails; another tab is never used instead.

### Several assistants at once

Any number of clients can be connected. In different tabs they work at the same time and do not slow each other down.

- A tab counts as in use while a client's script runs there and for two minutes after the client last touched it, or until the client disconnects. Another client that asks for the same page gets a new tab.
- Naming a tab by its id or as `"active"` always works, so one assistant can continue where another stopped. Scripts on the same tab then run one after another. A script waits up to 20 seconds for its turn.
- Agents that share one connection, such as sub-agents of the same client, look like one client here. Each should open its own tab with `newTab: true` and pass its id in every call. Their scripts run one after another, and one that has to wait for more than 20 seconds fails without doing anything.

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
- The server accepts local clients only. Requests that carry an `Origin` header are refused, so web pages cannot use it. Allow one with `MCP_CHROME_PRO_ALLOWED_ORIGINS`.
- Local files (`file://`) and extension pages can be neither opened nor read, also in tabs you opened yourself. To work on a local page, serve it over `http://localhost`.
- Files are uploaded only from `~/.mcp-chrome-pro/files` and your Downloads folder, see [Settings](#settings) to allow more. Files given as URLs are downloaded only from public addresses.
- Screenshots, recordings and saved data never replace an existing file. Data goes only into `~/.mcp-chrome-pro/files`, as text such as `.json` or `.csv`.
- A recording belongs to the client that started it and ends when that client disconnects. Routes and event listeners end with the script.
- Network recordings show passwords, tokens and cookies as `[hidden]`: in headers, addresses, JSON and form data. Events and routes hide them in headers only. This goes by the names of the fields, so a secret under an unusual name stays visible, and a script can still read whatever the page can.

### Requiring a token

By default every program on this computer can connect, including those of other user accounts. To let in only clients that have a token:

```bash
mcp-chrome-pro auth on
```

This prints the token and the command for Claude Code; the extension's popup shows them, too. It takes effect at once, also for clients that are already connected, so add the header `Authorization: Bearer <token>` to their settings. The command `mcp-chrome-pro stdio` needs no change, it reads the token by itself.

`mcp-chrome-pro auth` shows the token again and `mcp-chrome-pro auth off` lets everyone in. For a new token, switch it off and on.

The token is in `~/.mcp-chrome-pro/config.json`, which only your account can read. It keeps out other accounts, but not a malicious program that runs under yours.

## Settings

| Setting          | How                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------- |
| Port             | `mcp-chrome-pro install --port 12400`, then restart Chrome                                   |
| One browser only | `mcp-chrome-pro install --browser chrome`; the default is every installed Chromium browser   |
| Token            | `mcp-chrome-pro auth on` or `off`, see [Requiring a token](#requiring-a-token)               |
| Upload folders   | `mcp-chrome-pro install --upload-dir ~/work` adds one; the list is in `config.json`          |
| Files folder     | `~/.mcp-chrome-pro/files` holds recordings, traces and saved data                            |
| Timings          | `"timing": true` in `~/.mcp-chrome-pro/config.json` adds to every result where the time went |
| Length of a call | `"callSeconds": 20` in `config.json`, from 5 to 280; the default is 45                       |
| Several profiles | The first one with the extension serves the port; the next takes over when it closes         |

## Development

```bash
pnpm install
pnpm build
pnpm test        # unit tests
pnpm test:e2e    # real Chrome in a temporary profile; HEADED=1 shows it
pnpm test:soak   # does things at random for a minute and looks for what is left behind
```

For a release, `releaseNotes` in `packages/bridge/package.json` needs the new version and its main points in English and Chinese, up to four lines of 100 characters each. They are published with the package, and the popup of older versions shows them with the update.

`pnpm vendor:playwright [tag]` updates the page engine, `pnpm vendor:devtools` the rules that say why a style has no effect.

## Community

Questions, ideas and experiences are welcome on [LINUX DO](https://linux.do), and bugs in the [issues](https://github.com/972579/mcp-chrome-pro/issues).

## License

[MIT](https://github.com/972579/mcp-chrome-pro/blob/master/LICENSE). Includes code from Playwright (Apache-2.0) and Chrome DevTools (BSD-3-Clause).
