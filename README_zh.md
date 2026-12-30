# mcp-chrome-pro

[English](README.md)

让 AI 助手直接在你已经打开的 Chrome 标签页里工作的 MCP 服务。

- **直接用你的标签页。** 页面已经打开就在原标签页操作，沿用你的登录状态；没打开才在后台新开。不建分组，不抢焦点。
- **一次调用完成多步。** AI 用 Playwright 的写法写一小段脚本：定位、操作、等待、读取、循环，一次调用顶十几次。
- **轻量。** 只有 4 个工具，定义约 1700 token；扩展约 210 KB。
- **本地运行。** 所有内容都在你的电脑上执行，服务只监听 127.0.0.1，拒绝网页发来的请求，还可以要求令牌。

## 安装

需要 Node.js 20 以上、Chrome 120 以上（或其他 Chromium 浏览器）。

1. 安装桥接程序，扩展也包含在里面：

   ```bash
   npm install -g mcp-chrome-pro
   mcp-chrome-pro install
   ```

2. 加载扩展。打开 `chrome://extensions`，开启**开发者模式**，点击**加载已解压的扩展程序**，选择文件夹 `~/.mcp-chrome-pro/extension`。选择文件的窗口里看不到这个隐藏文件夹，Mac 上请按 ⌘⇧G 粘贴路径。Chrome 要求这一步由你手动完成，每个 Chrome 用户只需一次。

3. 在 AI 客户端里添加服务：

   ```bash
   claude mcp add --transport http mcp-chrome-pro http://127.0.0.1:12307/mcp
   ```

   其他客户端填写地址 `http://127.0.0.1:12307/mcp`；只支持 stdio 的客户端使用命令 `mcp-chrome-pro stdio`。

点击扩展图标可以查看连接状态，并复制上面的配置。遇到问题时运行 `mcp-chrome-pro doctor`。

### 更新

点击扩展图标，有新版本时弹窗会用几行文字列出主要变化。按**更新**，桥接程序和扩展会一起更新并重新加载。请保持开发者模式开启，关闭后 Chrome 会停用扩展。更新只能由你启动，AI 不能。

- 打开弹窗时会向 npm 查询最新版本，每天最多一次；点**检查更新**可以立即再查。查询使用你的 npm 所设置的源，不会发送你或标签页的任何信息。
- 桥接程序无法自行更新时，例如 npm 需要管理员权限，或者你是用 pnpm 安装的，弹窗会显示需要执行的命令。
- **从 0.1.2 或更早的版本升级**，需要最后手动更新一次：执行第 1 步的两条命令，重启 Chrome，再按第 2 步从那个文件夹加载扩展。它会取代旧的扩展，之前解压的文件夹可以删除。

发布页仍然提供扩展的 zip 文件，但从 zip 加载的扩展不会自动更新。

## 工具

| 工具         | 用途                                                     |
| ------------ | -------------------------------------------------------- |
| `run`        | 对标签页执行一段脚本                                     |
| `snapshot`   | 把页面读成带元素编号的无障碍树；重复读取时只返回变化部分 |
| `screenshot` | 截取可视区、整页或单个元素；可以给所有控件标上编号       |
| `tabs`       | 列出、打开、关闭、切换标签页                             |

脚本里可以使用 `page`、`tabs`、`state`（在多次调用之间保留）和 `console`：

```js
await page.getByLabel('邮箱').fill('ann@example.com');
await page.getByRole('button', { name: '搜索' }).click();
const rows = await page.locator('table tr').allInnerTexts();
return rows.filter((row) => row.includes('逾期'));
```

需要等数据的步骤，可以直接等对应的接口返回：

```js
const response = await page.waitForResponse('/api/search', () => page.click('#search'));
return response.json().total;
```

Playwright 的断言会一直等到条件成立；路由可以代替服务器回应请求：

```js
await page.route('**/api/orders', (route) => route.fulfill({ json: [] }));
await page.reload();
await expect(page.getByText('暂无订单')).toBeVisible();
```

数据太多、不适合直接返回时可以写成文件，也可以同时操作多个标签页：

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

支持跳转、定位、鼠标、键盘、iframe（含跨域）、Shadow DOM、弹窗、新窗口、上传、下载和页面事件。`page.markdown()` 可以读取文章正文，去掉菜单和表单。开发调试方面支持控制台日志、网络请求记录、携带页面 Cookie 的请求、性能分析和 GIF 录制。详细说明可用 `page.help()` 查看；这里没有的 Playwright 方法，报错时会给出替代写法。

### 调试页面样式

AI 会先查清页面为什么显示不对，在打开的页面上反复试改到满意，改完源码后再核对源码是否真的达到同样效果。只依赖浏览器本身和标准 source map，任何框架都能用。

```js
await page.measure('.toolbar > *');
// 一行元素，间距 8, 8, 12px；b → button：右侧 12px，中线对齐……
await page.inspect('.card', { props: ['margin'] });
// margin-top: 0px ← .box .card { margin-top: 0 !important } (src/card.scss:3); overrides .card { margin: 20px } (src/card.scss:2)
await page.css.preview('.box .card', { marginTop: '8px !important', borderRadius: 12 });
await page.css.export();
// .box .card { margin-top: 8px !important; /* replaces .box .card { margin-top: 0 !important } (src/card.scss:3) */ ……
await page.css.verify(); // 改完源码后：{ ok: true, checked: 2 }
```

- `inspect` 说明每个属性由哪条规则决定、在哪个文件哪一行、覆盖了哪些规则，以及声明为什么不起作用。能追踪 CSS 变量，也能查看 `:hover` 和 `::before`。Vue 和 React 18 及更早的开发版本还会给出组件文件。
- `css.preview` 不改动页面自己的样式，在禁止外部样式的页面上也能用。它会说明改变了什么（包括尺寸），以及没有生效的声明缺什么。新值会取代旧值，`css.undo()` 退回上一步。
- `css.variants` 把几种方案拼在一张图里，方便你挑选。
- `css.export` 给出最终结果，并注明该改源码里的哪条规则、在哪里。`css.verify` 在改完源码后核对效果，页面刷新过也可以。
- `measure` 给出间距和对齐情况；`css.compare` 列出两个元素的样式差异，可以跨标签页。
- `layout` 找出让页面变宽的元素、被遮挡的控件、被截断或重叠的文字、超出容器或被压缩的元素、变形的图片，可以一次检查多个窗口宽度。
- `visual.mark` 和 `visual.diff` 对比改动前后的页面，并附上对比图。
- `setViewportSize({ width: 390, height: 844, mobile: true })` 模拟手机，脚本结束时自动还原。

试改样式期间，Chrome 的调试提示条会在最后一步之后保留一分钟（平时是十秒），这样页面不会在两步之间上下跳动。

### 需要你参与的步骤

- `page.handoff('请登录，完成后点“完成”')` 会把标签页切到前台，在页面上显示提示，等你点击**完成**后继续。密码、验证码始终由你自己输入。
- `page.pickElement()` 请你点选一个元素，iframe 里的也可以。

### 耗时较长的脚本

很多 AI 助手等一次工具调用满 60 秒就会放弃，不管中间收到什么。所以这里的每次调用最长 45 秒。到时间还没跑完的脚本会继续运行，同时告诉 AI 它在做什么：停在哪一步、页面在等哪些请求、已经做了什么。AI 可以在下一次调用里接着等（`resume`），也可以停掉脚本（`stop`），都不会重复发送请求或重复点击。

如果一分钟内没有调用在等，脚本就会停止，例如你结束了对话。如果你的 AI 助手不到 60 秒就会放弃，可以把 `callSeconds` 设短一些，见[设置](#设置)。它只管脚本，打开页面可能会更久。

脚本总共能跑多久由 AI 决定：默认 30 秒，最长 5 分钟。续等只在同一个 MCP 会话里有效，如果客户端每次调用都新建会话，就用不了。

### 停止脚本

在 AI 客户端里取消调用，或者直接关掉客户端，正在运行的脚本会立即停止；还在排队的脚本不会再启动。如果耗时较长的脚本正好处在两次调用之间，点 Chrome 调试提示条上的**取消**可以立即停止它。

### 使用哪个标签页

1. AI 指定的标签页：编号、`"active"`（你正在看的页面），或标题、网址的一部分。
2. 已打开的、网址完全相同的标签页。
3. 已打开的同一页面，但查询参数或锚点不同：会在这个标签页里跳转。用 `#/…` 做路由的应用，每个路由算不同的页面。
4. 都没有时，在后台新开。

第 2、3 条会跳过其他客户端正在使用的标签页，见下文。

读取后台标签页不会惊动页面；只有脚本要操作或等待时，才会让页面以为自己获得了焦点。

脚本运行期间会一直留在它的标签页，你切换页面不受影响。标签页被关闭时直接报错，不会改去操作别的页面。

### 多个 AI 助手同时使用

可以同时连接任意多个客户端。各自在不同的标签页里工作时同时执行，互不拖慢。

- 客户端的脚本正在运行，或者 2 分钟内操作过，标签页就算被它占用；客户端断开后立即释放。这期间别的客户端打开同一个页面，会得到一个新标签页。
- 用编号或 `"active"` 指定标签页时不受限制，所以一个助手可以接着另一个的进度继续。这时同一个标签页上的脚本会依次执行，每个最多等 20 秒。
- 共用一个连接的 agent（例如同一个客户端的子 agent）在这里算同一个客户端。每个都应该用 `newTab: true` 打开自己的标签页，并在每次调用时传入它的编号。它们的脚本会依次执行，等待超过 20 秒的会直接报错，不做任何操作。

## 速度

同一浏览器、同一段脚本，9 次取中位数（macOS，无界面 Chrome 159，本地测试页），对比 Playwriter 0.15.1：

| 任务                           | mcp-chrome-pro | Playwriter |
| ------------------------------ | -------------- | ---------- |
| 填写 10 项表单并提交           | 181 ms         | 528 ms     |
| 翻 10 页读取 200 行            | 289 ms         | 969 ms     |
| 连续 5 次查询，接口各需 300 ms | 1577 ms        | 2024 ms    |
| 读取含 1800 个元素的页面       | 60 ms          | 470 ms     |

两者都通过各自的正式接口测量。Playwriter 的时间包含每次启动命令行程序的约 120 ms；两边快照的内容也不同，本项目会折叠长列表。这里只比较执行时间，实际使用中大部分时间花在模型思考上。可以用 `pnpm bench` 自己测。

## 工作原理

```
AI 客户端 ── MCP ──> 桥接程序（Node.js）── Native Messaging ──> 扩展
                                                                 ├─ 沙箱 Worker：执行脚本
                                                                 ├─ 页面引擎：定位、等待、快照
                                                                 └─ 调试器：真实输入、截图、日志
```

脚本在扩展内部执行，紧挨着页面，每一步不用跨进程往返。页面引擎就是 Playwright 自己的，从它的源码构建。AI 操作时，Chrome 会显示“正在调试此浏览器”的提示条，结束约 15 秒后消失。如果标签页已被其他工具调试，会改用模拟输入。

## 安全

连接到本服务的 AI，能在浏览器里做你能做的事。请只连接你信任的客户端，并注意网页上的文字可能试图误导模型。

- 脚本在沙箱中运行，没有网络和扩展权限，只能通过页面 API 操作。
- 服务只接受本机客户端。带 `Origin` 头的请求会被拒绝，因此网页无法调用；确有需要时可用 `MCP_CHROME_PRO_ALLOWED_ORIGINS` 放行。
- 本地文件（`file://`）和扩展页面不能打开也不能读取，你自己打开的标签页也一样。需要操作本地网页时，请用 `http://localhost` 提供。
- 只能上传 `~/.mcp-chrome-pro/files` 和“下载”文件夹里的文件，如需增加见[设置](#设置)。以网址提供的上传文件，只会从公网地址下载。
- 截图、录制和保存的数据不会覆盖已有的文件。数据只写入 `~/.mcp-chrome-pro/files`，且只能是 `.json`、`.csv` 这类文本文件。
- 录制只属于发起它的客户端，客户端断开后自动停止。路由和事件监听随脚本结束而失效。
- 网络记录会把请求头、网址、JSON 和表单里的密码、令牌、Cookie 显示为 `[hidden]`；事件和路由只隐藏请求头里的这些内容。判断依据是字段名，所以名称特殊的敏感信息仍会显示；脚本也仍然能读到页面自己能读到的内容。

### 要求令牌

默认情况下，这台电脑上的任何程序都能连接，包括其他用户账号的程序。如果只想让持有令牌的客户端连接：

```bash
mcp-chrome-pro auth on
```

命令会显示令牌和 Claude Code 的添加命令，扩展的弹窗里也能看到。开启后立即生效，已经连接的客户端也不例外，请在它们的设置里加上请求头 `Authorization: Bearer <令牌>`。使用 `mcp-chrome-pro stdio` 的客户端不用改，它会自己读取令牌。

`mcp-chrome-pro auth` 可再次查看令牌，`mcp-chrome-pro auth off` 关闭认证。要更换令牌，先关闭再开启。

令牌保存在 `~/.mcp-chrome-pro/config.json`，只有你的账号能读取。它能挡住其他账号，但挡不住以你的账号运行的恶意程序。

## 设置

| 设置             | 方法                                                                               |
| ---------------- | ---------------------------------------------------------------------------------- |
| 端口             | `mcp-chrome-pro install --port 12400`，然后重启 Chrome                             |
| 只注册一个浏览器 | `mcp-chrome-pro install --browser chrome`；默认注册所有已安装的 Chromium 浏览器    |
| 令牌             | `mcp-chrome-pro auth on` 或 `off`，见[要求令牌](#要求令牌)                         |
| 上传目录         | `mcp-chrome-pro install --upload-dir ~/work` 可增加一个；列表在 `config.json` 里   |
| 文件目录         | 录制、性能分析和保存的数据都在 `~/.mcp-chrome-pro/files`                           |
| 耗时明细         | 在 `~/.mcp-chrome-pro/config.json` 里加 `"timing": true`，每个结果会附上时间花在哪 |
| 单次调用时长     | 在 `config.json` 里加 `"callSeconds": 20`，可设 5 到 280，默认 45                  |
| 多个用户配置     | 第一个装有扩展的配置占用端口，它关闭后由下一个接管                                 |

## 开发

```bash
pnpm install
pnpm build
pnpm test        # 单元测试
pnpm test:e2e    # 用临时配置启动真实 Chrome；HEADED=1 可看到界面
pnpm test:soak   # 随机操作约一分钟，检查有没有残留
```

发布新版本前，要在 `packages/bridge/package.json` 的 `releaseNotes` 里写上新版本号和中英文的主要变化，每种语言最多 4 行，每行最多 100 个字符。它随 npm 包发布，旧版本的弹窗提示更新时会显示这些内容。

`pnpm vendor:playwright [标签]` 用于更新页面引擎，`pnpm vendor:devtools` 用于更新判断样式为何不生效的规则。

## 社区

使用交流、想法和反馈欢迎到 [LINUX DO](https://linux.do) 社区，问题也可以提交到 [Issues](https://github.com/972579/mcp-chrome-pro/issues)。

## 许可证

[MIT](LICENSE)。包含 Playwright（Apache-2.0）和 Chrome DevTools（BSD-3-Clause）的代码。
