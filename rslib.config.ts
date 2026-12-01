import { defineConfig } from '@rslib/core';
import { pluginPublint } from 'rsbuild-plugin-publint';

export default defineConfig({
  plugins: [pluginPublint()],
  tools: {
    rspack: {
      // Inline SQL migrations and Edge Function sources as strings.
      module: { rules: [{ resourceQuery: /raw/, type: 'asset/source' }] },
    },
  },
  lib: [
    {
      format: 'esm',
      syntax: 'es2023',
      dts: true,
      source: {
        tsconfigPath: './tsconfig.build.json',
        entry: {
          index: './src/index.ts',
          cli: './src/cli/index.ts',
        },
      },
      output: {
        target: 'node',
      },
    },
  ],
});
