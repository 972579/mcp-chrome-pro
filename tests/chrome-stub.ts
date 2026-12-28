/** Extension modules register listeners when they load; this makes that harmless in Node. */
const event = { addListener() {}, removeListener() {} };
const stub: unknown = new Proxy(function () {}, {
  get: (_target, name) => (String(name).startsWith('on') ? event : stub),
  apply: () => undefined,
});
(globalThis as { chrome?: unknown }).chrome = stub;
