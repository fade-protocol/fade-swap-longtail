import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The tests run in Node against recorded Jupiter answers; `cloudflare:workers` is replaced by a
// stub that gives the Durable Object its `env`, as the runtime does.
export default defineConfig({
  resolve: { alias: { 'cloudflare:workers': fileURLToPath(new URL('./test/cloudflareWorkersStub.ts', import.meta.url)) } },
  test: { include: ['test/**/*.test.ts', 'test/**/*.test.mjs'] },
});
