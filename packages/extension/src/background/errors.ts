/** Error whose message is meant for the model: what went wrong and, where useful, what to do. */
export class ToolError extends Error {}

/** The debugger cannot be attached, because another client holds the tab or Chrome forbids it. */
export class DebuggerUnavailableError extends ToolError {}

/** The page was loaded again or left while something was done in it. */
export class PageLeftError extends ToolError {}

/**
 * Read a message from any thrown value.
 * @param error Thrown value.
 * @returns Its message, or its string form.
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
