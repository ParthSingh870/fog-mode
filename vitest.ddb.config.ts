import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['backend/integration/**/*.ddb.test.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
