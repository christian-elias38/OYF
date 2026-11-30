import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    pool: 'threads',
    env: {
      NODE_ENV: 'test',
      SESSION_SECRET: 'test-secret-test-secret-test-secret-123',
      LOG_LEVEL: 'silent',
    },
  },
});
