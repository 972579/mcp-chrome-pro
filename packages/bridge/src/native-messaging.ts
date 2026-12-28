/** Chrome's native messaging framing: a 32-bit length followed by UTF-8 JSON. */
import type { Readable, Writable } from 'node:stream';

/** Chrome closes the connection when the host sends a larger message. */
const MAX_OUTGOING_BYTES = 1024 * 1024;

/**
 * Split an incoming stream into messages.
 * @param input Stream from Chrome.
 * @param onMessage Called once per message, in order.
 */
export function readMessages(input: Readable, onMessage: (message: unknown) => void): void {
  let chunks: Buffer[] = [];
  let size = 0;
  input.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    size += chunk.length;
    while (size >= 4) {
      // Joining only when a full message is there keeps large screenshots linear.
      if (chunks[0].length < 4) chunks = [Buffer.concat(chunks)];
      const length = chunks[0].readUInt32LE(0);
      if (size < length + 4) return;
      const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      const rest = buffer.subarray(length + 4);
      chunks = rest.length ? [rest] : [];
      size = rest.length;
      onMessage(JSON.parse(buffer.toString('utf8', 4, length + 4)));
    }
  });
}

/**
 * Send one message to Chrome.
 * @param output Stream to Chrome.
 * @param message JSON-serializable message; throws when it is over Chrome's limit.
 */
export function writeMessage(output: Writable, message: unknown): void {
  const body = Buffer.from(JSON.stringify(message));
  if (body.length > MAX_OUTGOING_BYTES)
    throw new Error('The request is larger than 1 MB, which Chrome does not accept.');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  output.write(Buffer.concat([header, body]));
}
