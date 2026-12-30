# Guide

[中文](guide_zh.md) · [Back to the README](../README.md)

How things behave in detail, and what can be set.

## Which tab is used

1. The tab the assistant names: an id, `"active"` for the one you are looking at, or part of its title or address.
2. The open tab with the same address.
3. An open tab with the same page but another query or anchor; it is navigated. In apps that route with `#/…`, every route counts as a page of its own.
4. A new background tab.

Rules 2 and 3 skip tabs that another client is using, see [Several assistants at once](#several-assistants-at-once).

Reading a background tab does not disturb it. The page is told that it is in focus only when a script acts or waits.

A running script stays on its tab when you switch to another one. If the tab is closed, the call fails; another tab is never used instead.

## Several assistants at once

Any number of clients can be connected. In different tabs they work at the same time and do not slow each other down.

- A tab counts as in use while a client's script runs there and for two minutes after the client last touched it, or until the client disconnects. Another client that asks for the same page gets a new tab.
- Naming a tab by its id or as `"active"` always works, so one assistant can continue where another stopped. Scripts on the same tab then run one after another. A script waits up to 20 seconds for its turn.
- Agents that share one connection, such as sub-agents of the same client, look like one client here. Each should open its own tab with `newTab: true` and pass its id in every call. Their scripts run one after another, and one that has to wait for more than 20 seconds fails without doing anything.

## Scripts that take long

Many assistants give up a tool call after 60 seconds, whatever happens meanwhile. So no call takes longer than 45 seconds here. A script that is not done by then goes on, and the assistant is told what it is doing: the step it is in, the requests that the page is waiting for, and what it has done so far. With the next call the assistant waits further (`resume`) or ends the script (`stop`). Nothing is sent or clicked a second time for that.

When no call waits for a script for a minute, it is stopped, for example because you have ended the conversation. If your assistant gives up earlier than after 60 seconds, set a shorter `callSeconds`, see [Settings](#settings). That is about scripts; opening a page can take longer.

How long a script may run in all is up to the assistant: 30 seconds unless it asks for more, and at most five minutes. A script can only be waited for in the same MCP session, so this does not work with a client that opens a new one for every call.

## Stopping a script

When you cancel a call in your AI client, or close the client, its script stops at once. A script that was still waiting for its turn does not start. If a long script goes on between two calls, **Cancel** on Chrome's debugging bar stops it at once.

## More examples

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

`page.markdown()` reads an article without menus and forms. `page.pickElement()` asks you to click an element, also in an iframe.

## Functions for a page's styles

- `inspect` names the rule that decides about each property, its file and line, the rules it overrides, and why a declaration has no effect. It follows CSS variables and looks at `:hover` and `::before`, too. In development builds of Vue, and of React up to 18, it also names the file of the component.
- `css.preview` leaves the page's own styles alone and works where the page forbids others. It says what changed, also in size, and what every declaration without effect lacks. A new value replaces the earlier one; `css.undo()` takes the last step back.
- `css.variants` shows several versions in one picture, so that you can choose.
- `css.export` returns what is left, with the rule to change and its place in the source. `css.verify` compares the page's own styles with it afterwards, also after a reload.
- `measure` gives gaps and alignment, `css.compare` lists in what two elements differ, also in two tabs.
- `layout` finds what makes a page wider than the window, covered controls, texts that are cut or lie on each other, elements that stick out or were squeezed, and distorted images, in several window sizes if you like.
- `visual.mark` and `visual.diff` compare how the page looks, with an image of before and after.
- `setViewportSize({ width: 390, height: 844, mobile: true })` emulates a phone until the script ends.

While styles are being tried out, Chrome's debugging bar stays for a minute after the last step instead of ten seconds, so that the page does not jump between two steps.

## Settings

| Setting          | How                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------- |
| Port             | `mcp-chrome-pro install --port 12400`, then restart Chrome                                   |
| One browser only | `mcp-chrome-pro install --browser chrome`; the default is every installed Chromium browser   |
| Token            | `mcp-chrome-pro auth on` or `off`, see [Requiring a token](#requiring-a-token)               |
| Web pages        | They are refused; the environment variable `MCP_CHROME_PRO_ALLOWED_ORIGINS` allows an origin |
| Upload folders   | `mcp-chrome-pro install --upload-dir ~/work` adds one; the list is in `config.json`          |
| Files folder     | `~/.mcp-chrome-pro/files` holds recordings, traces and saved data                            |
| Timings          | `"timing": true` in `~/.mcp-chrome-pro/config.json` adds to every result where the time went |
| Length of a call | `"callSeconds": 20` in `config.json`, from 5 to 280; the default is 45                       |
| Several profiles | The first one with the extension serves the port; the next takes over when it closes         |

## Requiring a token

By default every program on this computer can connect, including those of other user accounts. To let in only clients that have a token:

```bash
mcp-chrome-pro auth on
```

This prints the token and the command for Claude Code; the extension's popup shows them, too. It takes effect at once, also for clients that are already connected, so add the header `Authorization: Bearer <token>` to their settings. The command `mcp-chrome-pro stdio` needs no change, it reads the token by itself.

`mcp-chrome-pro auth` shows the token again and `mcp-chrome-pro auth off` lets everyone in. For a new token, switch it off and on.

The token is in `~/.mcp-chrome-pro/config.json`, which only your account can read. It keeps out other accounts, but not a malicious program that runs under yours.

## Files and recordings

- Files are uploaded only from `~/.mcp-chrome-pro/files` and your Downloads folder, see [Settings](#settings) to allow more. Files given as URLs are downloaded only from public addresses.
- Screenshots, recordings and saved data never replace an existing file. Data goes only into `~/.mcp-chrome-pro/files`, as text such as `.json` or `.csv`.
- A recording belongs to the client that started it and ends when that client disconnects. Routes and event listeners end with the script.
- Network recordings show passwords, tokens and cookies as `[hidden]`: in headers, addresses, JSON and form data. Events and routes hide them in headers only. This goes by the names of the fields, so a secret under an unusual name stays visible, and a script can still read whatever the page can.

## Updating

- When you open the popup, it asks npm for the newest version, at most once a day. **Check for updates** asks again. It uses the registry your npm is set up for; nothing about you or your tabs is sent.
- When the bridge cannot update itself, for example because npm needs administrator rights or you installed it with pnpm, the popup shows the commands to run instead.
- **From 0.1.2 or earlier**, update by hand one last time: run the two commands of step 1 in the README, restart Chrome, and load the extension from the folder in step 2. It takes the place of the old one, and you can delete the folder you unzipped.

Releases still contain the extension as a zip file. Loaded from there, it does not update.
