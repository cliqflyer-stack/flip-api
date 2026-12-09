import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The integration tests share one throwaway Postgres and reset its tables, so test
    // files must not run at the same time. The whole suite still takes a few seconds.
    fileParallelism: false,
  },
});
