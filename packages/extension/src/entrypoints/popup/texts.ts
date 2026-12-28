/** Words of the popup in the languages it speaks. */

export interface Texts {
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
}

const en: Texts = {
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
};

const zh: Texts = {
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
};

/**
 * Choose the texts for a browser language.
 * @param language Language tag such as `zh-CN`.
 * @returns Chinese texts for any kind of Chinese, English ones otherwise.
 */
export function textsFor(language: string): Texts {
  return /^zh\b/i.test(language) ? zh : en;
}
