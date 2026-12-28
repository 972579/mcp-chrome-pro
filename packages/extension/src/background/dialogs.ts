/** alert, confirm, prompt and beforeunload dialogs that open while a script is running. */
import { listen, send } from './debugger';

export interface DialogPolicy {
  action: 'accept' | 'dismiss';
  text?: string;
}

export interface DialogRecord {
  type: string;
  message: string;
  action: string;
}

/**
 * Answer dialogs of a tab until stopped. Without this an open dialog blocks every later step.
 * Alerts are accepted and other dialogs dismissed unless the script chose otherwise. Dialogs that
 * appear when no script runs are left to the user.
 * @param tabId Tab whose debugger connection the caller holds.
 * @param policy Returns the script's current choice, if any.
 * @param onDialog Told about every dialog that was answered.
 * @returns Function that stops answering.
 */
export function answerDialogs(
  tabId: number,
  policy: () => DialogPolicy | undefined,
  onDialog: (dialog: DialogRecord) => void,
): () => void {
  return listen(tabId, (method, params) => {
    if (method !== 'Page.javascriptDialogOpening') return;
    const chosen = policy();
    // Leaving the page is what the script asked for, so beforeunload never blocks it.
    const action =
      chosen?.action ??
      (params.type === 'confirm' || params.type === 'prompt' ? 'dismiss' : 'accept');
    onDialog({ type: params.type, message: params.message, action });
    send(tabId, 'Page.handleJavaScriptDialog', {
      accept: action === 'accept',
      promptText: chosen?.text ?? params.defaultPrompt,
    }).catch(() => undefined);
  });
}
