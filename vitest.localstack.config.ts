import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['backend/integration/localstack.e2e.test.ts'],
    testTimeout: 90000,
    hookTimeout: 30000,
  },
});
