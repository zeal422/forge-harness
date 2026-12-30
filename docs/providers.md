# Providers, BYOK & OAuth

Forge ships presets for 30 model providers with BYOK (bring your own key) and an OAuth flow for providers that allow it. The provider selection and the model dropdown live in the composer; credentials are managed in the **Providers** modal.

## Supported providers

| Provider                 | Adapter kind        | Base URL                                                     | Environment key                   | OAuth      |
| ------------------------ | ------------------- | ------------------------------------------------------------ | --------------------------------- | ---------- |
| OpenAI                   | `openai-compatible` | `https://api.openai.com/v1`                                  | `OPENAI_API_KEY`                  | -          |
| ChatGPT subscription     | `responses`         | `https://chatgpt.com/backend-api/codex`                      | none (OAuth only)                 | available  |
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
| GitHub Copilot           | `responses`         | `https://api.githubcopilot.com`                              | none (OAuth only)                 | device     |
| OpenRouter               | `openai-compatible` | `https://openrouter.ai/api/v1`                               | `OPENROUTER_API_KEY`              | available  |
| Vercel AI Gateway        | `openai-compatible` | `https://ai-gateway.vercel.sh/v1`                            | `AI_GATEWAY_API_KEY`              | -          |
| Hugging Face Router      | `openai-compatible` | `https://router.huggingface.co/v1`                           | `HF_TOKEN`                        | -          |
| ZenMux                   | `openai-compatible` | `https://zenmux.ai/api/v1`                                   | `ZENMUX_API_KEY`                  | -          |
| ZenMux (Anthropic)       | `anthropic`         | `https://zenmux.ai/api/anthropic`                            | `ZENMUX_API_KEY` (shared)         | -          |
| NVIDIA NIM               | `openai-compatible` | `https://integrate.api.nvidia.com/v1`                        | `NVIDIA_API_KEY`                  | -          |
| Ollama (local)           | `openai-compatible` | `http://127.0.0.1:11434/v1`                                  | none required                     | -          |
| LM Studio (local)        | `openai-compatible` | `http://127.0.0.1:1234/v1`                                   | none required                     | -          |
| llama.cpp server (local) | `openai-compatible` | `http://127.0.0.1:8080/v1`                                   | none required                     | -          |
| Custom / self-hosted     | `openai-compatible` | `FORGE_CUSTOM_BASE_URL` (default `http://127.0.0.1:8000/v1`) | `FORGE_CUSTOM_API_KEY` (optional) | -          |

\* Anthropic OAuth requires the operator to register an OAuth client first (see below). Ollama's base URL can be moved with `FORGE_OLLAMA_BASE_URL`. The two ZenMux presets share the `ZENMUX_API_KEY` environment variable but keep separate stored credentials: a key saved in the UI for one ZenMux preset does not carry over to the other. Model lists are static suggestions, not a live discovery result; gateway presets (OpenRouter, Vercel, Hugging Face, ZenMux) serve many more models than the dropdown suggests, and local presets read their model ids from the environment variables below.

Preset `baseUrl` values must be valid `http://` or `https://` URLs with a nonempty host, no trailing slash, and no query, fragment, or userinfo. Local endpoints such as `http://localhost:11434/v1` are supported. Every preset can also be pointed at a regional endpoint or an internal proxy with `FORGE_<ID>_BASE_URL`, where `<ID>` is the uppercase provider id. For example, Qwen's Singapore endpoint is `FORGE_QWEN_BASE_URL=https://dashscope-intl.aliyuncs.com/compatible-mode/v1`. The override is read when presets are resolved.

The **LM Studio** and **llama.cpp server** presets are local endpoints like Ollama, with model ids from `FORGE_LMSTUDIO_MODELS` and `FORGE_LLAMACPP_MODELS` respectively (comma-separated, falling back to `qwen4`; the first id is the default). Their base URLs are fixed at `http://127.0.0.1:1234/v1` and `http://127.0.0.1:8080/v1`, movable with the usual `FORGE_<ID>_BASE_URL` override.

The **Custom / self-hosted** preset covers any OpenAI-compatible endpoint that is not listed above: vLLM, LocalAI, LiteLLM, an internal gateway, and so on. Set `FORGE_CUSTOM_BASE_URL` to the endpoint (it should end in `/v1`), `FORGE_CUSTOM_API_KEY` when the endpoint requires a bearer token, and `FORGE_CUSTOM_MODELS` to a comma-separated list of the model ids the server has loaded. Without `FORGE_CUSTOM_MODELS` the model dropdown offers `qwen4`; replace it with the ids your server actually serves.

Z.AI is a regular BYOK preset like the others: paste a key into its Providers card or set `ZAI_API_KEY`. Its endpoint is text-only, so image attachments are sent as an explicit note instead of failing the run.

OpenAI GPT-6.x models serve tool calling only on the Responses API, so requests with tools from the OpenAI preset post to `POST /v1/responses` with `store: false` and request encrypted reasoning content back; text-only requests stay on Chat Completions. Generated input message items carry an explicit `type: 'message'` so strict Responses endpoints (self-hosted llama.cpp, Azure AI Foundry project endpoints) accept fallback history reconstructed after a provider switch or import. Completed Responses output items are stored server-side with the session and replayed in order ahead of their `function_call_output` on later requests; readable strings inside them are redacted at rest like message bodies, while ids and encrypted reasoning stay intact. If a run stops between parallel calls, the unanswered calls replay as paired interrupted calls (a synthesized call plus its interrupted output, sharing the same mapped call id, unique per session when a provider reuses ids) so the session stays valid on Responses, Chat Completions, and Anthropic alike instead of leaving it unusable. They are stripped from every client-facing serialization and export. Streamed `reasoning_content` from Chat Completions endpoints is echoed back only to presets that declared they expect it (DeepSeek, the GLM family, Moonshot/Kimi, Fireworks, whose models ignore the extra field when they do not use it, and Together AI); every other endpoint receives no such field, so switching a session to a strict gateway cannot fail on reasoning captured under another provider. Anthropic thinking blocks, when the endpoint streams them, get the same treatment: preserved verbatim (signatures included) as server-side replay state and returned unchanged in their original position. A turn whose blocks carry a configured secret drops the whole set instead of storing or replaying it, since editing a signed block would break its signature, and a turn that streamed more than one text block has its thinking set withheld rather than replayed after the reconstructed text merge. Thinking blocks are bound to the exact request prefix that produced them (model, system prompt, tools, and prior messages); when that prefix has changed, Forge drops the stale blocks for that turn whole instead of replaying them, and later turns are rechecked against the prefix that remains. Forge never requests thinking parameters itself, and neither kind of replay state is ever shown in the transcript.

## Credential resolution order

For every run, `resolveProviderAuth` picks the first available credential:

1. **Stored credential**: an encrypted row in SQLite, saved through Settings > Providers (BYOK) or an OAuth login.
2. **Environment variable**: the provider's key env var, read at run time, never persisted.
3. **Nothing**: for providers that require auth the run fails fast with a message telling you exactly which env var or UI action unblocks it. Credential-less providers (Ollama, LM Studio, llama.cpp) run directly.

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

Forge ships three OAuth shapes beside the standard PKCE redirect flow. The machinery lives in `lib/providers/oauth.ts` with one strategy module per provider shape.

**Standard redirect (Anthropic).** The operator supplies their own registered client id: set `FORGE_ANTHROPIC_OAUTH_CLIENT_ID` (and optionally `FORGE_ANTHROPIC_OAUTH_CLIENT_SECRET`) and the Providers card shows an OAuth button. Anthropic's terms restrict OAuth tokens to first-party clients, so Forge never ships a built-in Anthropic client id.

**OpenRouter.** Client-less PKCE. Forge opens `https://openrouter.ai/auth` with the code challenge, callback URL, and a generated state that OpenRouter returns unchanged. The callback matches the pending flow by that state (and checks the server-derived app origin), deletes it before exchanging, and stores the returned key as an ordinary API-key credential labelled `OpenRouter OAuth`. Starting a new login replaces the previous pending flow for the same origin, and a late callback from the replaced login fails on its unknown state without touching the active flow.

**ChatGPT subscription (Codex).** Uses the built-in Codex OAuth client with a fixed loopback redirect (`http://localhost:1455/auth/callback`). Pressing Connect binds a short-lived listener on `127.0.0.1:1455` on the machine running Forge, opens the OpenAI authorize page, and the browser returns to that listener, which verifies the state, exchanges the code (form-encoded) and stores the tokens plus the account id claim. This only works when the Forge app origin the browser loaded is a loopback origin (localhost, 127.0.0.1, or ::1), because the fixed callback resolves on the browser's own machine; it is unavailable on hosted deployments (Vercel) and for non-loopback remote origins, where the button is hidden, unless both the app and port 1455 are reached through localhost forwarding on the browser machine. Starting a second login closes the first listener and discards its pending flow.

**GitHub Copilot (device flow).** Pressing Connect requests a GitHub device code with the public VS Code client id, shows the user code and verification link, and polls until GitHub returns a token. That token is exchanged at GitHub's internal Copilot token endpoint, and the resulting Copilot token is stored with the GitHub token kept as the refresh credential (refresh re-exchanges it). This is unofficial: GitHub may change or block the public client id or the internal endpoint at any time. Only github.com accounts are supported; Enterprise endpoints are not read. Its suggested model is GPT-5.3 Codex, which Copilot serves on the Responses API only, so Copilot requests always use that API.

For redirect flows, pressing **Connect** opens a popup to the provider authorize URL with `response_type=code`, `state`, `code_challenge` (S256) and the redirect URI `/api/providers/:id/oauth/callback`. After approval the callback route exchanges the code and stores the tokens encrypted; the callback page `postMessage`s the result to the opener so Settings updates live. Use **Disconnect** to remove the stored token.

Pending flows expire (10 minutes for redirect flows; the provider-stated lifetime for device flows) and live in the `oauth_pending` table, so app-callback (Anthropic/OpenRouter) and device (Copilot) logins survive a server restart. The ChatGPT loopback listener is in-memory only and is not restored after a restart, so a restart during ChatGPT sign-in requires pressing Connect again. Expired rows are rejected and deleted at lookup, pruned on boot, on new flow starts and exchanges, and by a periodic sweep every 5 minutes.

## Connection tests and health

- `POST /api/providers/:id/test` performs a real request against the provider (a models request for OpenAI-compatible providers, the Anthropic equivalent with `x-api-key` / `anthropic-version` headers) and reports HTTP status, a snippet of the error body or the model count. Presets with `modelsUrl: null` (ChatGPT subscription, ZenMux Anthropic protocol) skip the probe and only report that a credential is present.
- `GET /api/health` reports database state, whether any provider credential is configured, the stranded credential count, gate and secret booleans, schema versions, sweeper state, and a timestamp. It never returns credential values.
- The sidebar shows a model-health badge when credentials are missing.

## Switching providers per session

The composer has two dropdowns: **Provider** and **Model**. The provider dropdown (and the same pickers in the run panel and Settings defaults) lists only providers that have a credential (stored or env key), credential-free local runtimes, and the provider the current session or saved default already uses, so an unconfigured provider never renders blank. Other cloud presets stay in Settings > Providers, where keys are added, and remain reachable with the typed `/provider` command over the full catalog. Long option lists include a filter box at the top of the menu, so a provider below the fold can be found by typing its name or id. Changing either applies to the next run of the current session; the session row remembers `providerId` and `model`, so resuming it keeps the provider context. Presets (grouped under `lib/providers/presets-*.ts` and assembled in `lib/providers/presets.ts`) also define the model suggestions per provider, so the model list works without `HARNESS_MODELS`. The NVIDIA NIM preset lists 14 chat models: the previous five plus NVIDIA's general chat Free Endpoint models. Free Endpoint is NVIDIA's trial tier, so that part of the list can drift as NVIDIA changes the offering.

## Adding a provider

Every provider that speaks the OpenAI Chat Completions API is a data-only change: add one object to the matching group module under `lib/providers/presets-*.ts` with a unique `id`, `label`, `baseUrl`, `docsUrl`, `envKeys`, `models`, `defaultModel`, `authMethods` and `requiresAuth`. The adapter, Settings > Providers, the connection test and the credential chain pick it up automatically. Add the matching row to the table above and the environment variable to `.env.example`.

Only two cases need code: a provider with a non-OpenAI wire protocol (add a `ProviderKind` and an `LLMClient` implementation under `lib/agent/llm/`, re-exported from `@/lib/agent/llm`), or a non-standard OAuth flow (a new strategy module under `lib/providers/oauth-*.ts`, dispatched from `lib/providers/oauth.ts`; standard redirect PKCE is data-only via the preset `oauth` object).
