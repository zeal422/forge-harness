export type ProviderKind = 'openai-compatible' | 'anthropic' | 'responses';

export type AuthMethod = 'api-key' | 'oauth';

export type OAuthFlowKind = 'redirect' | 'device';

export interface OAuthPreset {
  /** Authorization flow shape; defaults to 'redirect'. */
  flow?: OAuthFlowKind;
  /** Authorization endpoint (redirect flows). */
  authorizeUrl?: string;
  /** Device-code endpoint (device flows). */
  deviceCodeUrl?: string;
  /** Token endpoint for code exchange and refresh. */
  tokenUrl: string;
  /** Scopes to request; empty or absent sends none. */
  scope?: string;
  /** Built-in public client id shipped with Forge. */
  clientId?: string;
  /** Environment variable that must contain the OAuth client id. */
  clientIdEnv?: string;
  /** Optional environment variable with a confidential client secret. */
  clientSecretEnv?: string;
  /** Fixed redirect URI overriding the app-origin callback (loopback flows). */
  redirectUri?: string;
  /** Token endpoint body encoding; defaults to 'json'. */
  tokenRequestFormat?: 'json' | 'form';
  /** Extra fixed query parameters for the authorize URL. */
  extraAuthorizeParams?: Record<string, string>;
  /** Human-facing notes shown in the UI and docs. */
  notes: string;
}

export interface ProviderModelSuggestion {
  id: string;
  label: string;
  /** Documented context window in tokens; absent means the limit is unknown. */
  contextWindow?: number;
}

export interface ProviderPreset {
  id: string;
  label: string;
  kind: ProviderKind;
  baseUrl: string;
  docsUrl: string;
  /** Environment variables checked for a BYOK API key. */
  envKeys: string[];
  /**
   * Lets sibling presets share one env key: duplicate env keys validate
   * only when every preset using the key declares the same non-empty group.
   */
  envKeyGroup?: string;
  /** Static headers sent on provider API requests, never on OAuth endpoints. */
  headers?: Record<string, string>;
  /**
   * Connection-test models URL. Undefined derives the default from baseUrl;
   * null skips the network probe entirely (credential presence only).
   */
  modelsUrl?: string | null;
  models: ProviderModelSuggestion[];
  defaultModel: string;
  authMethods: AuthMethod[];
  /** false for providers that work without credentials (local runtimes). */
  requiresAuth: boolean;
  /**
   * True when the endpoint expects streamed `reasoning_content` echoed back
   * on assistant messages (DeepSeek and the GLM family require it after
   * tool calls). Endpoints without it may reject the field outright, so
   * captured reasoning stays unserialized there.
   */
  echoReasoningContent?: boolean;
  /** Present when the provider has a standard OAuth authorization-code flow. */
  oauth?: OAuthPreset;
}

export type CredentialKind = 'api-key' | 'oauth';

export interface ApiKeyCredential {
  kind: 'api-key';
  apiKey: string;
  label?: string;
}

export interface OAuthCredential {
  kind: 'oauth';
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds when the access token expires, when known. */
  expiresAt?: number;
  accountLabel?: string;
  /** Provider account id from the token (ChatGPT workspace account). */
  accountId?: string;
}

export type ProviderCredential = ApiKeyCredential | OAuthCredential;

export class ProviderError extends Error {
  readonly code: string;
  readonly providerId: string;

  constructor(message: string, providerId: string, code = 'PROVIDER_ERROR') {
    super(message);
    this.name = 'ProviderError';
    this.providerId = providerId;
    this.code = code;
  }
}

export interface ProviderCredentialSummary {
  providerId: string;
  kind: CredentialKind;
  source: 'stored' | 'environment' | 'none';
  /** Masked secret preview, safe to render. */
  preview: string | null;
  label: string | null;
  expiresAt: string | null;
  updatedAt: string | null;
}
