import { defineConfig } from 'vitest/config';
import { playwrightAliases } from './packages/engine/scripts/plugin.mjs';

export default defineConfig({
  resolve: { alias: playwrightAliases },
  test: { include: ['tests/**/*.test.ts'], setupFiles: ['tests/chrome-stub.ts'] },
});
