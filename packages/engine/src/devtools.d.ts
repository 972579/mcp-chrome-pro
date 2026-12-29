/** Minimal types for the vendored files of Chrome DevTools, which are bundled without a type check. */
declare module '@devtools/CSSRuleValidator' {
  /** Computed values by property; only `get` is used. */
  type Values = Pick<Map<string, string>, 'get'>;
  export interface Hint {
    getMessage(): unknown;
    getPossibleFixMessage(): unknown;
  }
  export const cssRuleValidatorsMap: Map<
    string,
    {
      getHint(property: string, own: Values, parent?: Values, nodeName?: string): Hint | undefined;
    }[]
  >;
}
