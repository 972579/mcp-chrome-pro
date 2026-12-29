/** Marks that lead the extension's worker from the engine to elements and stylesheets. */

/**
 * Name of the attribute that marks an element. Every mark has one of its own, so that several calls
 * can work on an element at the same time, and nothing that the page has there is changed. When a
 * call marks several elements, the value of the attribute is the number of each.
 * @param token Letters, digits and hyphens that nothing else uses.
 */
export const markAttribute = (token: string) => `data-mcp-mark-${token}`;

/**
 * Custom property in a rule that matches nothing, which stylesheets with tried-out styles start
 * with. Without it nobody could tell them from those that the page's own scripts make.
 */
export const PREVIEW_MARK = '--mcp-preview';
