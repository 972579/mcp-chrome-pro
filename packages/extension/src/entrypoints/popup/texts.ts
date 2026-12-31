/** Words of the popup in the languages it speaks. */
import type { ReleaseNotes } from '@mcp-chrome-pro/protocol';

export interface Texts {
  /** Language of these texts, to choose the same for the notes about a version. */
  language: keyof ReleaseNotes;
  ready: string;
  readyText: string;
  /** Instead of `readyText` when clients need the token. */
  readyTokenText: string;
  connecting: string;
  connectingText: string;
  portTaken: string;
  portTakenText: (port: number) => string;
  serverDown: string;
  serverDownText: string;
  notInstalled: string;
  notInstalledText: string;
  noAnswer: string;
  noAnswerText: string;
  address: string;
  addTo: string;
  /** Title of the two parts above while they are folded, because there is a new version. */
  connectClient: string;
  otherClient: string;
  installStep: string;
  registerStep: string;
  otherPortStep: string;
  checkStep: string;
  reconnect: string;
  reconnecting: string;
  copy: string;
  copied: string;
  extension: string;
  bridge: string;
  checkUpdate: string;
  checking: string;
  upToDate: string;
  checkFailed: string;
  updateAvailable: (version: string) => string;
  updateNow: (version: string) => string;
  updateInterrupts: (running: number) => string;
  updateAnyway: string;
  installing: string;
  updateFailed: string;
  updateStep: string;
  applyStep: string;
  /** The bridge has this version, but Chrome loads the extension from another folder. */
  otherFolder: (version: string) => string;
  loadStep: string;
  /** The extension is in the right folder, but still has the old version. */
  notReplaced: string;
}

const en: Texts = {
  language: 'en',
  ready: 'Ready',
  readyText: 'AI assistants can work in your tabs.',
  readyTokenText: 'AI assistants that have the token can work in your tabs.',
  connecting: 'Connecting',
  connectingText: 'Starting the local bridge…',
  portTaken: 'Port in use',
  portTakenText: (port) =>
    `Something else uses port ${port}, usually another Chrome profile with this extension. This one takes over when it closes.`,
  serverDown: 'Server not running',
  serverDownText: 'The local bridge started, but AI clients cannot reach it.',
  notInstalled: 'Not connected yet',
  notInstalledText: 'Install the local bridge. It connects AI clients to this browser.',
  noAnswer: 'Bridge not responding',
  noAnswerText: 'The local bridge is installed, but the connection ended.',
  address: 'MCP address',
  addTo: 'Add to your AI client',
  connectClient: 'Connect an AI client',
  otherClient: 'Other',
  installStep: 'Install it',
  registerStep: 'Connect it to Chrome',
  otherPortStep: 'Or pick another port, then restart Chrome',
  checkStep: 'Find out what is wrong',
  reconnect: 'Reconnect',
  reconnecting: 'Connecting…',
  copy: 'Copy',
  copied: 'Copied',
  extension: 'Extension',
  bridge: 'Bridge',
  checkUpdate: 'Check for updates',
  checking: 'Checking…',
  upToDate: 'Up to date',
  checkFailed: 'Could not check for updates.',
  updateAvailable: (version) => `Version ${version} is available.`,
  updateNow: (version) => `Update to ${version}`,
  updateInterrupts: (running) =>
    running === 1
      ? 'A script is running. The update would stop it.'
      : `${running} scripts are running. The update would stop them.`,
  updateAnyway: 'Update anyway',
  installing: 'Updating… This window closes when it is done.',
  updateFailed: 'The update did not work. The old version is still in use.',
  updateStep: 'Update in a terminal',
  applyStep: 'Then start using it',
  otherFolder: (version) =>
    `Version ${version} is installed, but Chrome loads this extension from another folder. Change that once, and updates work by themselves.`,
  loadStep:
    'Open chrome://extensions, click “Load unpacked” and choose this folder (on a Mac, press ⌘⇧G and paste the path)',
  notReplaced: 'The files of this extension could not be replaced.',
};

const zh: Texts = {
  language: 'zh',
  ready: '已就绪',
  readyText: 'AI 助手可以使用你的标签页。',
  readyTokenText: '持有令牌的 AI 助手可以使用你的标签页。',
  connecting: '正在连接',
  connectingText: '正在启动本地程序…',
  portTaken: '端口被占用',
  portTakenText: (port) =>
    `端口 ${port} 已被使用，通常是另一个 Chrome 用户也装了本扩展。对方关闭后，这里会自动接管。`,
  serverDown: '服务没有启动',
  serverDownText: '本地程序已运行，但 AI 客户端还连不上它。',
  notInstalled: '尚未连接',
  notInstalledText: '请安装本地程序，AI 客户端通过它连接这个浏览器。',
  noAnswer: '本地程序没有响应',
  noAnswerText: '本地程序已安装，但连接中断了。',
  address: 'MCP 地址',
  addTo: '添加到 AI 客户端',
  connectClient: '连接 AI 客户端',
  otherClient: '其他',
  installStep: '安装本地程序',
  registerStep: '连接到 Chrome',
  otherPortStep: '或者换一个端口，然后重启 Chrome',
  checkStep: '检查哪里出了问题',
  reconnect: '重新连接',
  reconnecting: '正在连接…',
  copy: '复制',
  copied: '已复制',
  extension: '扩展',
  bridge: '本地程序',
  checkUpdate: '检查更新',
  checking: '正在检查…',
  upToDate: '已是最新版本',
  checkFailed: '检查更新失败。',
  updateAvailable: (version) => `有新版本 ${version}。`,
  updateNow: (version) => `更新到 ${version}`,
  updateInterrupts: (running) => `有 ${running} 个脚本正在运行，更新会中断它们。`,
  updateAnyway: '仍要更新',
  installing: '正在更新…完成后此窗口会关闭。',
  updateFailed: '更新没有成功，仍在使用旧版本。',
  updateStep: '在终端里更新',
  applyStep: '然后启用新版本',
  otherFolder: (version) =>
    `已安装 ${version}，但 Chrome 是从别的文件夹加载本扩展的。改一次，以后就能自动更新。`,
  loadStep:
    '打开 chrome://extensions，点“加载已解压的扩展程序”，选择这个文件夹（Mac 上按 ⌘⇧G 粘贴路径）',
  notReplaced: '本扩展的文件没能替换成新版本。',
};

/**
 * Choose the texts for a browser language.
 * @param language Language tag such as `zh-CN`.
 * @returns Chinese texts for any kind of Chinese, English ones otherwise.
 */
export function textsFor(language: string): Texts {
  return /^zh\b/i.test(language) ? zh : en;
}
