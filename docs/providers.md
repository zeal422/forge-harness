# Providers, BYOK & OAuth

Forge ships presets for 22 model providers with BYOK (bring your own key) and an OAuth flow for providers that allow it. The provider selection and the model dropdown live in the composer; credentials are managed in the **Providers** modal.

## Supported providers

| Provider                 | Adapter kind        | Base URL                                                     | Environment key                   | OAuth      |
| ------------------------ | ------------------- | ------------------------------------------------------------ | --------------------------------- | ---------- |
| OpenAI                   | `openai-compatible` | `https://api.openai.com/v1`                                  | `OPENAI_API_KEY`                  | -          |
| Anthropic                | `anthropic`         | `https://api.anthropic.com`                                  | `ANTHROPIC_API_KEY`               | available* |
| Google Gemini            | `openai-compatible` | `https://generativelanguage.googleapis.com/v1beta/openai`    | `GEMINI_API_KEY`                  | -          |
| xAI (Grok)               | `openai-compatible` | `https://api.x.ai/v1`                                        | `XAI_API_KEY`                     | -          |
| Mistral AI               | `openai-compatible` | `https://api.mistral.ai/v1`                                  | `MISTRAL_API_KEY`                 | -          |
| DeepSeek                 | `openai-compatible` | `https://api.deepseek.com/v1`                                | `DEEPSEEK_API_KEY`                | -          |
| Alibaba Qwen (DashScope) | `openai-compatible` | `https://dashscope.aliyuncs.com/compatible-mode/v1`          | `DASHSCOPE_API_KEY`               | -          |
| Zhipu AI (BigModel)      | `openai-compatible` | `https://open.bigmodel.cn/api/paas/v4`                       | `ZHIPUAI_API_KEY`                 | -          |
| Z.AI                     | `openai-compatible` | `https://api.z.ai/api/paas/v4`                               | `ZAI_API_KEY`                     | -          |
| Moonshot AI (Kimi)       | `openai-compatible` | `https://api.moonshot.ai/v1`                                 | `MOONSHOT_API_KEY`                | -          |
| Groq                     | `openai-compatible` | `https://api.groq.com/openai/v1`                             | `GROQ_API_KEY`                    | -          |
| Cerebras                 | `openai-compatible` | `https://api.cerebras.ai/v1`                                 | `CEREBRAS_API_KEY`                | -          |
| Together AI              | `openai-compatible` | `https://api.together.ai/v1`                                 | `TOGETHER_API_KEY`                | -          |
| Fireworks AI             | `openai-compatible` | `https://api.fireworks.ai/inference/v1`                      | `FIREWORKS_API_KEY`               | -          |
| DeepInfra                | `openai-compatible` | `https://api.deepinfra.com/v1/openai`                        | `DEEPINFRA_API_KEY`               | -          |
| SiliconFlow              | `openai-compatible` | `https://api.siliconflow.cn/v1`                              | `SILICONFLOW_API_KEY`             | -          |
| Novita AI                | `openai-compatible` | `https://api.novita.ai/v3/openai`                            | `NOVITA_API_KEY`                  | -          |
| Nebius AI Studio         | `openai-compatible` | `https://api.studio.nebius.com/v1`                           | `NEBIUS_API_KEY`                  | -          |
| OpenRouter               | `openai-compatible` | `https://openrouter.ai/api/v1`                               | `OPENROUTER_API_KEY`              | -          |
| ZenMux                   | `openai-compatible` | `https://zenmux.ai/api/v1`                                   | `ZENMUX_API_KEY`                  | -          |
| Ollama (local)           | `openai-compatible` | `http://127.0.0.1:11434/v1`                                  | none required                     | -          |
| Custom / self-hosted     | `openai-compatible` | `FORGE_CUSTOM_BASE_URL` (default `http://127.0.0.1:8000/v1`) | `FORGE_CUSTOM_API_KEY` (optional) | -          |

\* OAuth requires the operator to register an OAuth client with the provider first (see below); today that is Anthropic. Ollama's base URL can be moved with `FORGE_OLLAMA_BASE_URL`.

Preset `baseUrl` values must be valid `http://` or `https://` URLs with a nonempty host, no trailing slash, and no query, fragment, or userinfo. Local endpoints such as `http://localhost:11434/v1` are supported. Every preset can also be pointed at a regional endpoint or an internal proxy with `FORGE_<ID>_BASE_URL`, where `<ID>` is the uppercase provider id. For example, Qwen's Singapore endpoint is `FORGE_QWEN_BASE_URL=https://dashscope-intl.aliyuncs.com/compatible-mode/v1`. The override is read when presets are resolved.

The **Custom / self-hosted** preset covers any OpenAI-compatible endpoint that is not listed above: vLLM, LM Studio, llama.cpp, LocalAI, LiteLLM, an internal gateway, and so on. Set `FORGE_CUSTOM_BASE_URL` to the endpoint (it should end in `/v1`), `FORGE_CUSTOM_API_KEY` when the endpoint requires a bearer token, and `FORGE_CUSTOM_MODELS` to a comma-separated list of the model ids the server has loaded. Without `FORGE_CUSTOM_MODELS` the model dropdown offers `qwen4`; replace it with the ids your server actually serves.

Z.AI is a regular BYOK preset like the others: paste a key into its Providers card or set `ZAI_API_KEY`. Its endpoint is text-only, so image attachments are sent as an explicit note instead of failing the run.

OpenAI GPT-6.x models serve tool calling only on the Responses API, so requests with tools from the OpenAI preset post to `POST /v1/responses` with `store: false` and request encrypted reasoning content back; text-only requests stay on Chat Completions. Generated input message items carry an explicit `type: 'message'` so strict Responses endpoints (self-hosted llama.cpp, Azure AI Foundry project endpoints) accept fallback history reconstructed after a provider switch or import. Completed Responses output items are stored server-side with the session and replayed in order ahead of their `function_call_output` on later requests; readable strings inside them are redacted at rest like message bodies, while ids and encrypted reasoning stay intact. If a run stops between parallel calls, the unanswered calls replay as paired interrupted calls (a synthesized call plus its interrupted output, sharing the same mapped call id, unique per session when a provider reuses ids) so the session stays valid on Responses, Chat Completions, and Anthropic alike instead of leaving it unusable. They are stripped from every client-facing serialization and export. Streamed `reasoning_content` from Chat Completions endpoints is echoed back only to presets that declared they expect it (DeepSeek, the GLM family, Moonshot/Kimi, and Fireworks, whose models ignore the extra field when they do not use it); every other endpoint receives no such field, so switching a session to a strict gateway cannot fail on reasoning captured under another provider. Anthropic thinking blocks, when the endpoint streams them, get the same treatment: preserved verbatim (signatures included) as server-side replay state and returned unchanged in their original position. A turn whose blocks carry a configured secret drops the whole set instead of storing or replaying it, since editing a signed block would break its signature, and a turn that streamed more than one text block has its thinking set withheld rather than replayed after the reconstructed text merge. Thinking blocks are bound to the exact request prefix that produced them (model, system prompt, tools, and prior messages); when that prefix has changed, Forge drops the stale blocks for that turn whole instead of replaying them, and later turns are rechecked against the prefix that remains. Forge never requests thinking parameters itself, and neither kind of replay state is ever shown in the transcript.

## Credential resolution order

For every run, `resolveProviderAuth` picks the first available credential:

1. **Stored credential**: an encrypted row in SQLite, saved through Settings > Providers (BYOK) or an OAuth login.
2. **Environment variable**: the provider's key env var, read at run time, never persisted.
3. **Nothing**: for providers that require auth the run fails fast with a message telling you exactly which env var or UI action unblocks it. Credential-less providers (Ollama) run directly.

If a stored OAuth token is expired, a refresh token exists, and OAuth is configured, it is refreshed transparently before the run and the new token is persisted. Concurrent runs share one in-flight refresh. A failed refresh falls through to the existing access token so the provider returns its own auth error.

## BYOK: storing a key in the UI

1. Open **Settings** (sidebar button), then the **Providers** section.
2. Search the provider list, select the provider, paste the API key into the detail pane, press **Save**.
3. The detail flips to a masked preview (`gsk_…cdef`), the badge shows **stored**, and **Test** performs a live models request against the provider with your key.

Storage details:

- Keys are encrypted with AES-256-GCM (`lib/providers/crypto.ts`) before they touch the database. Each row stores version, IV, auth tag and ciphertext.
- The encryption key comes from `FORGE_SECRET_KEY` or, absent that, an auto-generated key file at `HARNESS_DATA/.secret` with mode 0600. With an env secret, new rows use `v2` payloads: AES-256-GCM under a scrypt-derived key with a random 16-byte salt per credential. Without one, new rows use `v1` payloads under the generated file key. Decryption dispatches on the version prefix and tries the legacy key first, then the file key for `v1` rows, so file-key rows stay readable after a secret is set later. Older `v1` rows sealed with the legacy SHA-256 derivation of an env secret stay readable only under that same secret. An existing key file that does not contain a valid key is refused rather than overwritten; delete the file to generate a new key (rows sealed under the lost key stay unreadable).
- That upgrade path is one-way in practice: `v2` rows decrypt only under the `FORGE_SECRET_KEY` that sealed them. Removing or rotating the secret without notice strands those rows, so the server probes for this at boot (`instrumentation.ts`): when `v2` rows exist and the secret is unset, startup prints a warning instead of waiting for a run to fail. To rotate the secret, re-seal the rows: `FORGE_PREVIOUS_SECRET_KEY=<old> FORGE_SECRET_KEY=<new> bun run credentials:rotate` decrypts every `v2` row with the old secret and re-seals it under the new one (all `v1` rows are left alone: file-key `v1` rows stay readable through the file-key fallback, but legacy env-key `v1` rows are not migrated and will not decrypt under the new secret). Before rotating away from a secret that sealed legacy env-key `v1` rows, re-save those credentials while the old secret is set so they become `v2` rows, then rotate, or keep the old secret. After a successful rotation the old secret no longer opens any rotated `v2` rows.
- The browser never sees secrets; it gets masked previews and connection-test results.
- **Delete** removes the row; the next run falls back to the environment variable.

## OAuth login

The OAuth machinery (PKCE + state, `lib/providers/oauth.ts`) implements the standard authorization-code flow and is enabled per provider once you register a client:

1. Set the client id (and optional secret) environment variable. For Anthropic: `FORGE_ANTHROPIC_OAUTH_CLIENT_ID` and `FORGE_ANTHROPIC_OAUTH_CLIENT_SECRET`. The Providers card then shows an OAuth button.
2. Press **Connect** in the modal. Forge opens a popup to the provider's authorize URL with `response_type=code`, `state`, `code_challenge` (S256) and the redirect URI `/api/providers/:id/oauth/callback`.
3. After you approve, the provider redirects to the callback route, which exchanges the code for tokens and stores them encrypted (`accountLabel: "OAuth account"`). The callback page `postMessage`s the result to the opener so the modal updates live.
4. Use **Disconnect** to remove the stored token.

Pending flows carry a random `state` + PKCE verifier, expire after 10 minutes, and live in the `oauth_pending` table so a server restart does not strand a login. Expired rows are pruned on boot, whenever a new flow starts or an exchange runs, and by a periodic sweep every 5 minutes, so a long-lived process never accumulates them.

> Anthropic's terms restrict OAuth tokens to first-party clients; Forge ships the flow mechanics and only enables them when you supply your own registered client id. The same pattern applies to any future provider: add an `oauth` object to the preset in `lib/providers/presets.ts` (authorize URL, token URL, scope, client-id env var) and the UI picks it up automatically.

## Connection tests and health

- `POST /api/providers/:id/test` performs a real request against the provider (a models request for OpenAI-compatible providers, the Anthropic equivalent with `x-api-key` / `anthropic-version` headers) and reports HTTP status, a snippet of the error body or the model count.
- `GET /api/health` reports database state, whether any provider credential is configured, the stranded credential count, gate and secret booleans, schema versions, sweeper state, and a timestamp. It never returns credential values.
- The sidebar shows a model-health badge when credentials are missing.

## Switching providers per session

The composer has two dropdowns: **Provider** and **Model**. Changing either applies to the next run of the current session; the session row remembers `providerId` and `model`, so resuming it keeps the provider context. Presets in `lib/providers/presets.ts` also define the model suggestions per provider, so the model list works without `HARNESS_MODELS`.

## Adding a provider

Every provider that speaks the OpenAI Chat Completions API is a data-only change: add one object to `PROVIDER_PRESETS` in `lib/providers/presets.ts` with a unique `id`, `label`, `baseUrl`, `docsUrl`, `envKeys`, `models`, `defaultModel`, `authMethods` and `requiresAuth`. The adapter, Settings > Providers, the connection test and the credential chain pick it up automatically. Add the matching row to the table above and the environment variable to `.env.example`.

Only two cases need code: a provider with a non-OpenAI wire protocol (add a `ProviderKind` and an `LLMClient` implementation under `lib/agent/llm/`, re-exported from `@/lib/agent/llm`), or an OAuth flow (add an `oauth` preset; the existing PKCE machinery handles the rest).
