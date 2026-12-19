import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    fileParallelism: false,
    include: [
      'backend/integration/localstack.e2e.test.ts',
      'backend/integration/awsProof.localstack.test.ts',
    ],
    testTimeout: 140000,
    hookTimeout: 30000,
  },
});
