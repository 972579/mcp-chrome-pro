import { describe, expect, it } from 'vitest';
import { textsFor } from '../packages/extension/src/entrypoints/popup/texts';
import { viewOf } from '../packages/extension/src/entrypoints/popup/view';

const texts = textsFor('en-US');
const status = { version: '1.0.0', port: 12400, listening: false };

describe('viewOf', () => {
  it('uses the real port in the address and in every client setting', () => {
    const view = viewOf({ connected: true, status: { ...status, listening: true } }, texts);
    expect(view.tone).toBe('ready');
    expect(view.address).toBe('http://127.0.0.1:12400/mcp');
    expect(view.clients).toHaveLength(3);
    for (const { code } of view.clients!) expect(code).toContain(view.address);
    expect(JSON.parse(view.clients![2].code).mcpServers['mcp-chrome-pro'].url).toBe(view.address);
  });

  it('puts the token into the settings when clients need one', () => {
    const state = { connected: true, status: { ...status, listening: true, token: 'abc' } };
    const view = viewOf(state, texts);
    expect(view.text).toBe(texts.readyTokenText);
    const [claude, codex, other] = view.clients!.map(({ code }) => code);
    expect(claude).toMatch(/ --header "Authorization: Bearer abc"$/);
    expect(codex).toBe('codex mcp add mcp-chrome-pro -- mcp-chrome-pro stdio');
    expect(JSON.parse(other).mcpServers['mcp-chrome-pro'].headers).toEqual({
      Authorization: 'Bearer abc',
    });
  });

  it('is waiting until the first attempt has ended', () =>
    expect(viewOf({ connected: false }, texts)).toMatchObject({
      tone: 'waiting',
      canReconnect: false,
    }));

  it('explains the installation when the bridge is missing', () => {
    const error = 'Specified native messaging host not found.';
    const view = viewOf({ connected: false, error }, texts);
    expect(view.steps!.map((step) => step.code)).toEqual([
      'npm install -g mcp-chrome-pro',
      'mcp-chrome-pro install',
    ]);
    expect(view.canReconnect).toBe(true);
  });

  it('shows the original message when the bridge is installed but fails', () =>
    expect(viewOf({ connected: false, error: 'Native host has exited.' }, texts)).toMatchObject({
      tone: 'problem',
      detail: 'Native host has exited.',
      canReconnect: true,
    }));

  it('suggests another port when this one is taken', () => {
    const error = 'Port 12400 is in use, probably by another Chrome profile with this extension.';
    const view = viewOf({ connected: true, status, error }, texts);
    expect(view.title).toBe('Port in use');
    expect(view.steps![0].code).toBe('mcp-chrome-pro install --port 12401');
  });
});

describe('textsFor', () => {
  it.each([
    ['zh-CN', '已就绪'],
    ['zh-TW', '已就绪'],
    ['zh', '已就绪'],
    ['en-GB', 'Ready'],
    ['de', 'Ready'],
  ])('%s', (language, ready) => expect(textsFor(language).ready).toBe(ready));
});
