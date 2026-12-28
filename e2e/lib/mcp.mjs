/** Minimal MCP client over HTTP, so tests see exactly what a real client receives. */

/** One MCP session. */
export class McpClient {
  /** @param {number} port MCP port. */
  constructor(port) {
    this.url = `http://127.0.0.1:${port}/mcp`;
    this.nextId = 0;
  }

  /**
   * Send one JSON-RPC message.
   * @param {object} body Message.
   * @returns {Promise<any>} Response message, or undefined for notifications.
   */
  async post(body) {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(this.session ? { 'mcp-session-id': this.session } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...body }),
    });
    this.session ??= response.headers.get('mcp-session-id');
    const text = await response.text();
    return text ? JSON.parse(text) : undefined;
  }

  /** Open the session. @returns {Promise<McpClient>} This client. */
  async connect() {
    const params = {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'e2e', version: '0' },
    };
    const reply = await this.post({ id: ++this.nextId, method: 'initialize', params });
    if (!reply?.result) throw new Error(`initialize failed: ${JSON.stringify(reply)}`);
    await this.post({ method: 'notifications/initialized' });
    return this;
  }

  /** End the session, like a client that is closed properly. @returns {Promise<void>} */
  async close() {
    await fetch(this.url, { method: 'DELETE', headers: { 'mcp-session-id': this.session } });
  }

  /** List the tools. @returns {Promise<object[]>} Tool definitions. */
  async tools() {
    return (await this.post({ id: ++this.nextId, method: 'tools/list' })).result.tools;
  }

  /**
   * Call a tool.
   * @param {string} name Tool name.
   * @param {object} [args] Arguments.
   * @returns {Promise<{text: string, images: object[], isError: boolean}>} Text and images.
   */
  async call(name, args = {}) {
    const reply = await this.post({
      id: ++this.nextId,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    if (reply.error) throw new Error(reply.error.message);
    const { content, isError } = reply.result;
    return {
      text: content
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('\n'),
      images: content.filter((c) => c.type === 'image'),
      isError: !!isError,
    };
  }

  /**
   * Run a script and return its value.
   * @param {string} code Script.
   * @param {object} [args] Other `run` arguments.
   * @returns {Promise<any>} The parsed return value; throws when the script failed.
   */
  async run(code, args = {}) {
    const { text, isError } = await this.call('run', { code, ...args });
    if (isError) throw new Error(text);
    const value = /^=> ([\s\S]*)$/m.exec(text)?.[1];
    if (value === undefined) return undefined;
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
}
