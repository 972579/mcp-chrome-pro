/**
 * Minimal types for the vendored Playwright modules. The vendored sources are bundled by esbuild
 * and deliberately kept out of this project's type check, so only what we call is declared here.
 */
declare module '@playwright-injected' {
  export type ElementState =
    | 'visible'
    | 'hidden'
    | 'enabled'
    | 'disabled'
    | 'editable'
    | 'checked'
    | 'unchecked'
    | 'indeterminate';
  export interface ParsedSelector {
    parts: { name: string; source: string }[];
  }
  export class InjectedScript {
    /** Elements of the last snapshot by ref; this is where refs are looked up. */
    _lastAriaSnapshotForQuery?: {
      /** `kept` and `seenAt` are what an entry of ours has besides, see `keepRef` in engine.ts. */
      info: Map<
        string,
        { readonly element: Element; readonly kept?: Element; readonly seenAt?: number }
      >;
    };
    constructor(window: Window, options: Record<string, unknown>);
    parseSelector(selector: string): ParsedSelector;
    querySelectorAll(selector: ParsedSelector, root: Node): Element[];
    strictModeViolationError(selector: ParsedSelector, matches: Element[]): Error;
    readonly utils: {
      asLocator(language: 'javascript', selector: string): string;
      getAriaRole(element: Element): string | null;
      getElementAccessibleNameText(element: Element, includeHidden: boolean): string;
      isElementVisible(element: Element): boolean;
      normalizeWhiteSpace(text: string): string;
    };
    generateSelectorSimple(element: Element): string;
    previewNode(node: Node): string;
    retarget(
      node: Node,
      behavior: 'none' | 'follow-label' | 'no-follow-label' | 'button-link',
    ): Element | null;
    elementState(
      node: Node,
      state: ElementState,
      frameVisible?: boolean,
    ): { matches: boolean; received?: string };
    expectHitTarget(
      point: { x: number; y: number },
      element: Element,
    ): 'done' | { hitTargetDescription: string };
    fill(node: Node, value: string): 'error:notconnected' | 'needsinput' | 'done';
    selectText(node: Node): 'error:notconnected' | 'done';
    selectOptions(node: Node, options: Record<string, unknown>[]): string[] | string;
    dispatchEvent(node: Node, type: string, init?: object): void;
    ariaSnapshot(
      node: Node,
      options: {
        mode: 'ai' | 'default';
        depth?: number;
        /** Added by our build, see `snapshotPlugin`. */
        skip?: (node: Node) => string | undefined;
      },
    ): string;
    expect(
      element: Element,
      options: Record<string, unknown>,
      elements: Element[],
      frameVisible: boolean,
    ): Promise<{ matches: boolean; received?: { value?: unknown } }>;
  }
}
declare module '@injected/ariaSnapshot' {
  /** Added by our build, see `snapshotPlugin`: the number of the last ref that was given. */
  export const refCounter: { last: number };
}
declare module '@playwright-isomorphic/selectorParser' {
  export interface ParsedSelector {
    parts: { name: string; source: string; body: unknown }[];
  }
  /** Splits at frame boundaries: every chunk but the last one selects an iframe element. */
  export function splitSelectorByFrame(selector: string): {
    anyFrame: boolean;
    chunks: ParsedSelector[];
  };
  export function stringifySelector(selector: ParsedSelector, forceEngineName?: boolean): string;
}
declare module '@playwright-isomorphic/locatorUtils' {
  export interface ByRoleOptions {
    checked?: boolean | 'mixed';
    description?: string | RegExp;
    disabled?: boolean;
    exact?: boolean;
    expanded?: boolean;
    includeHidden?: boolean;
    level?: number;
    name?: string | RegExp;
    pressed?: boolean | 'mixed';
    selected?: boolean;
  }
  type TextOptions = { exact?: boolean };
  export function getByRoleSelector(role: string, options?: ByRoleOptions): string;
  export function getByTextSelector(text: string | RegExp, options?: TextOptions): string;
  export function getByLabelSelector(text: string | RegExp, options?: TextOptions): string;
  export function getByPlaceholderSelector(text: string | RegExp, options?: TextOptions): string;
  export function getByAltTextSelector(text: string | RegExp, options?: TextOptions): string;
  export function getByTitleSelector(text: string | RegExp, options?: TextOptions): string;
  export function getByTestIdSelector(attribute: string, testId: string | RegExp): string;
}
declare module '@playwright-isomorphic/stringUtils' {
  export function escapeForTextSelector(text: string | RegExp, exact: boolean): string;
}
