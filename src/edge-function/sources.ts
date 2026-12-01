import type { FunctionFile } from '../management/client.ts';
import handler from './handler.ts?raw';
import index from './index.ts?raw';
import transform from './transform.ts?raw';
import typesense from './typesense.ts?raw';

export const FUNCTION_SLUG = 'typesense-sync';
export const FUNCTION_ENTRYPOINT = 'index.ts';

/** Edge Function sources, inlined at build time so deploys need no filesystem access. */
export const functionFiles: readonly FunctionFile[] = [
  { name: 'index.ts', content: index },
  { name: 'handler.ts', content: handler },
  { name: 'transform.ts', content: transform },
  { name: 'typesense.ts', content: typesense },
];
