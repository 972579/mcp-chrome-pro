import { defineConfig } from 'vitest/config';
import { devtoolsVitePlugin, playwrightAliases } from './packages/engine/scripts/plugin.mjs';

export default defineConfig({
  plugins: [devtoolsVitePlugin as never],
  resolve: { alias: playwrightAliases },
  test: { include: ['tests/**/*.test.ts'], setupFiles: ['tests/chrome-stub.ts'] },
});
