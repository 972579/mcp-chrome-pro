/** Marks that lead the extension's worker from the engine to an element. */

/**
 * Name of the attribute that marks an element. Every mark has one of its own, so that several calls
 * can work on an element at the same time, and nothing that the page has there is changed.
 * @param token Letters, digits and hyphens that nothing else uses.
 */
export const markAttribute = (token: string) => `data-mcp-mark-${token}`;
