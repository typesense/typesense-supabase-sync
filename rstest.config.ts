import { defineConfig } from '@rstest/core';

export default defineConfig({
  testEnvironment: 'node',
  testTimeout: 120_000,
  hookTimeout: 180_000,
  include: ['tests/**/*.test.ts'],
  tools: {
    rspack: {
      module: {
        rules: [{ resourceQuery: /raw/, type: 'asset/source' }],
      },
    },
  },
});
