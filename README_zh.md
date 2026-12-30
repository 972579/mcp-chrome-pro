# mcp-chrome-pro

[English](README.md)

让 AI 助手直接在你已经打开的 Chrome 标签页里工作的 MCP 服务。

- **直接用你的标签页。** 页面已经打开就在原标签页操作，沿用你的登录状态；没打开才在后台新开。不建分组，不抢焦点。
- **一次调用完成多步。** AI 用 Playwright 的写法写一小段脚本：定位、操作、等待、读取、循环，一次调用顶十几次。
- **支持任意 MCP 客户端，可以多个同时用。** 各自在自己的标签页里工作。脚本耗时超过客户端的等待时限也会继续运行，下一次调用就能拿到结果。
- **也适合网页开发。** 能查出页面显示不对是哪条规则造成的，在打开的页面上试改，改完源码再核对。
- **轻量。** 只有 4 个工具，定义约 1800 token；扩展约 210 KB。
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

更新时点击扩展图标，按**更新**即可。更新只能由你启动，AI 不能。请保持开发者模式开启，关闭后 Chrome 会停用扩展。需要手动更新时见[更新](docs/guide_zh.md#更新)。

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

支持跳转、定位、鼠标、键盘、iframe（含跨域）、Shadow DOM、弹窗、新窗口、上传、下载和页面事件。开发调试方面支持控制台日志、网络请求记录、携带页面 Cookie 的请求、性能分析和 GIF 录制。详细说明可用 `page.help()` 查看；这里没有的 Playwright 方法，报错时会给出替代写法。

密码、验证码始终由你自己输入：`page.handoff('请登录，完成后点“完成”')` 会在标签页里显示提示，等你点击**完成**后继续。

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

还可以把几种方案拼在一张图里、找出让页面变宽或遮住控件的元素、对比改动前后的页面，以及模拟手机，见[相关函数](docs/guide_zh.md#页面样式相关的函数)。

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
- 服务只接受本机客户端，并拒绝网页发来的请求。默认情况下，这台电脑上的任何程序都能连接；执行 `mcp-chrome-pro auth on` 后，只有[持有令牌](docs/guide_zh.md#要求令牌)的客户端才能连接。
- 本地文件（`file://`）和扩展页面不能打开也不能读取，你自己打开的标签页也一样。需要操作本地网页时，请用 `http://localhost` 提供。
- 只能上传你允许的文件夹里的文件，保存的数据不会覆盖已有的文件。
- 网络记录会按字段名隐藏密码、令牌和 Cookie；脚本仍然能读到页面自己能读到的内容。

## 更多

[使用指南](docs/guide_zh.md)说明了会使用哪个标签页、多个 AI 助手如何共用浏览器、耗时较长的脚本如何处理，以及全部设置。如何构建、测试和发布见 [CLAUDE.md](CLAUDE.md)。

## 社区

使用交流、想法和反馈欢迎到 [LINUX DO](https://linux.do) 社区，问题也可以提交到 [Issues](https://github.com/972579/mcp-chrome-pro/issues)。

## 许可证

[MIT](LICENSE)。包含 Playwright（Apache-2.0）和 Chrome DevTools（BSD-3-Clause）的代码。
