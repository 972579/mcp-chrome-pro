/** Minimal types for @paulirish/trace_engine, whose own declarations need the DevTools sources. */
declare module '@paulirish/trace_engine/analyze-trace.mjs' {
  export function polyfillDOMRect(): void;
}
declare module '@paulirish/trace_engine/models/trace/trace.js' {
  interface InsightSet {
    url: URL;
    model: object;
    navigation?: object;
  }
  export const TraceModel: {
    Model: {
      createWithAllHandlers(): {
        parse(events: never): Promise<void>;
        parsedTrace(): { insights: Map<string, InsightSet> | null } | null;
      };
    };
  };
  export const Insights: {
    Common: {
      getLCP(set: InsightSet): { value: number } | null;
      getCLS(set: InsightSet): { value: number };
      getINP(set: InsightSet): { value: number } | null;
    };
  };
}
