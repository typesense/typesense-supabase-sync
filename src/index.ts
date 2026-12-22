export type { FailedEvent, HandlerOptions, SyncEvent } from './edge-function/handler.ts';
export { createHandler, SECRET_HEADER } from './edge-function/handler.ts';
export { FUNCTION_SLUG, functionFiles } from './edge-function/sources.ts';
export { coerceDocument } from './edge-function/transform.ts';
export type {
  CollectionSchema,
  TypesenseClient,
  TypesenseConfig,
  TypesenseField,
} from './edge-function/typesense.ts';
export { createTypesenseClient, TypesenseError } from './edge-function/typesense.ts';
export type {
  AddTableOptions,
  AddTableResult,
  DeliveryTarget,
  InstallOptions,
  ProgressEvent,
  SyncKitOptions,
  SyncStatus,
  TablePreview,
  TableStatus,
} from './kit.ts';
export { SECRET_NAMES, SyncKit } from './kit.ts';
export type {
  DeployFunctionOptions,
  FunctionFile,
  ManagementClientOptions,
  Project,
} from './management/client.ts';
export { ManagementClient } from './management/client.ts';
export { AuthorizationRevokedError, SupabaseApiError } from './management/errors.ts';
export type {
  OAuthClientConfig,
  OAuthTokenProviderOptions,
  OAuthTokens,
  PkcePair,
} from './management/oauth.ts';
export {
  buildAuthorizeUrl,
  createPkcePair,
  createState,
  exchangeCode,
  OAuthTokenProvider,
  REQUIRED_OAUTH_SCOPES,
  refreshTokens,
} from './management/oauth.ts';
export type { TokenProvider } from './management/tokens.ts';
export { personalAccessToken } from './management/tokens.ts';
export type { Migration } from './migrations/index.ts';
export { LATEST_SCHEMA_VERSION, migrate, migrations } from './migrations/index.ts';
export type { ColumnInfo, InferredSchema } from './schema.ts';
export { inferCollectionSchema, introspectTable, typesenseType } from './schema.ts';
export type { SqlExecutor } from './sql.ts';
export { VERSION } from './version.ts';
