/** alert, confirm, prompt and beforeunload dialogs that open while a script is running. */
import { listen, send } from './debugger';

export interface DialogPolicy {
  action: 'accept' | 'dismiss';
  text?: string;
}

/** A dialog that has just opened. */
export interface OpenDialog {
  type: string;
  message: string;
  defaultValue: string;
}

export interface DialogRecord {
  type: string;
  message: string;
  action: string;
}

/** What to do with a dialog. `user` leaves it on the screen; undefined means the default. */
export type DialogDecision = DialogPolicy | 'user' | undefined;

/**
 * Answer dialogs of a tab until stopped. Without this an open dialog blocks every later step.
 * Alerts are accepted and other dialogs dismissed unless the script chose otherwise. Dialogs that
 * appear when no script runs are left to the user.
 * @param tabId Tab whose debugger connection the caller holds.
 * @param decide Returns the script's choice for a dialog, or a promise of it.
 * @param onDialog Told about every dialog that was answered.
 * @returns Function that stops answering.
 */
export function answerDialogs(
  tabId: number,
  decide: (dialog: OpenDialog) => DialogDecision | Promise<DialogDecision>,
  onDialog: (dialog: DialogRecord) => void,
): () => void {
  return listen(tabId, async (method, params) => {
    if (method !== 'Page.javascriptDialogOpening') return;
    const { type, message, defaultPrompt = '' } = params;
    const chosen = await decide({ type, message, defaultValue: defaultPrompt });
    if (chosen === 'user') return;
    // Leaving the page is what the script asked for, so beforeunload never blocks it.
    const action =
      chosen?.action ?? (type === 'confirm' || type === 'prompt' ? 'dismiss' : 'accept');
    onDialog({ type, message, action });
    send(tabId, 'Page.handleJavaScriptDialog', {
      accept: action === 'accept',
      promptText: chosen?.text ?? defaultPrompt,
    }).catch(() => undefined);
  });
}
