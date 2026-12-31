import { describe, expect, it } from 'vitest';
import { textsFor } from '../packages/extension/src/entrypoints/popup/texts';
import type { UpdateState } from '../packages/extension/src/background/updater';
import { updateViewOf, viewOf } from '../packages/extension/src/entrypoints/popup/view';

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

describe('updateViewOf', () => {
  const info = { latest: '1.1.0', automatic: true, command: 'npm install -g mcp-chrome-pro@1.1.0' };
  const byHand = [info.command, 'mcp-chrome-pro install'];
  /** Describe an update while extension and bridge have version 1.0.0, unless told otherwise. */
  const view = (update: Partial<UpdateState>, { asked = false, bridge = '1.0.0' } = {}) =>
    updateViewOf(
      {
        connected: true,
        status: { ...status, version: bridge, extensionDir: '/home/extension' },
        update: { phase: 'idle', ...update },
      },
      '1.0.0',
      asked,
      texts,
    );
  const codes = (steps?: { code: string }[]) => steps?.map(({ code }) => code);

  it('says nothing without news', () => {
    expect(view({})).toBeUndefined();
    expect(view({ phase: 'checking' })).toBeUndefined();
    expect(view({ info: { ...info, latest: '1.0.0' } })).toBeUndefined();
    const lost = { connected: false, update: { phase: 'idle' as const, info } };
    expect(updateViewOf(lost, '1.0.0', true, texts)).toBeUndefined();
  });
  it('offers a newer version', () =>
    expect(view({ info })?.button).toEqual({ label: 'Update to 1.1.0', force: false }));
  it('says what is new in the language of the popup, for as long as the user can decide', () => {
    const notes = { en: ['Faster'], zh: ['更快'] };
    const news = { ...info, notes };
    expect(view({ info: news })?.notes).toEqual(['Faster']);
    expect(view({ info: { ...news, automatic: false } })?.notes).toEqual(['Faster']);
    const state = { connected: true, status, update: { phase: 'idle' as const, info: news } };
    expect(updateViewOf(state, '1.0.0', false, textsFor('zh-CN'))?.notes).toEqual(['更快']);
    expect(view({ info })?.notes).toBeUndefined();
    expect(view({ info: news, running: 1 })?.notes).toBeUndefined();
    expect(view({ info: { ...news, latest: '1.0.0' } })).toBeUndefined();
  });
  it('shows the commands when the bridge cannot install it', () => {
    const { button, steps } = view({ info: { ...info, automatic: false } })!;
    expect(button).toBeUndefined();
    expect(codes(steps)).toEqual(byHand);
  });
  it('asks before it stops scripts', () => {
    expect(view({ info, running: 1 })).toEqual({
      text: 'A script is running. The update would stop it.',
      button: { label: 'Update anyway', force: true },
    });
    expect(view({ info, running: 2 })?.text).toContain('2 scripts');
  });
  it('offers nothing to press while it installs', () =>
    expect(view({ phase: 'installing', info })).toEqual({ text: texts.installing }));
  it('explains a failed update and how to do it by hand', () => {
    const { detail, steps } = view({ info, failed: { step: 'install', reason: 'no space' } })!;
    expect(detail).toBe('no space');
    expect(codes(steps)).toEqual(byHand);
  });
  it('mentions a failed check only to someone who asked for it', () => {
    const failed = { step: 'check' as const, reason: 'offline' };
    expect(view({ failed })).toBeUndefined();
    // Nothing has to be done about it, so the rest of the popup stays as it is.
    expect(view({ failed }, { asked: true })).toMatchObject({ detail: 'offline', isMinor: true });
    expect(view({ info, failed }, { asked: true })?.isMinor).toBeUndefined();
  });
  it('says where to load the extension from when it stayed behind', () => {
    const behind = { bridge: '1.1.0' };
    expect(codes(view({ managed: false }, behind)?.steps)).toEqual(['/home/extension']);
    expect(codes(view({ managed: true }, behind)?.steps)).toEqual(['mcp-chrome-pro doctor']);
    // Loading the folder would bring an older version than the one in use.
    expect(view({ managed: false }, { bridge: '0.9.0' })).toBeUndefined();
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
