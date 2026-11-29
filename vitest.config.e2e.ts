import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    env: {
      // The scaffold smoke test validates configuration but never connects.
      DATABASE_URL: 'postgresql://smoke.invalid:5432/smoke_test',
    },
  },
});
