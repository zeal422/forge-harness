# Forge documentation

Forge is a full-stack LLM harness for coding tasks: a tool registry, a permission system, persistent event history, a streaming agent loop and a workspace-aware UI. This folder is the reference documentation.

## Guides

| Document                                    | Contents                                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------------------- |
| [Architecture](./architecture.md)           | System diagram, the agent loop, the SSE event protocol, persistence model               |
| [Tools](./tools.md)                         | The 12 built-in tools: arguments, risks, output shape and limits                        |
| [Permissions & security](./permissions.md)  | Permission modes, approval flow, sandboxing and threat model                            |
| [Providers, BYOK & OAuth](./providers.md)   | Multi-provider setup, API keys, environment fallbacks, OAuth login                      |
| [Projects & settings](./projects.md)        | Project folders, scratch sessions, Settings defaults, folder browsing                   |
| [Development](./development.md)             | Running, testing, coverage thresholds, e2e, linting, configuration, and review evidence |
| [Research](./research/harness-landscape.md) | Comparison with opencode, Claude Code, Codex CLI and Gemini CLI, gap list and roadmap   |

## Quick links

- Getting started: `bun install && bun run dev`, then open the app on port 3000.
- Adding a provider key: open **Settings > Providers** in the sidebar, paste a key, hit **Save**. Keys are encrypted with AES-256-GCM before they touch the database (see [providers](./providers.md)).
- Working in a real folder: register it under **Settings > Projects**, then start a session from the project picker (see [projects](./projects.md)).
- Changing how much the agent can do without asking: switch the permission mode in the composer (`auto`, `default` or `plan`; see [permissions](./permissions.md)).
- Test everything: `bun run check` runs verify (architecture guard, typecheck, ESLint, Prettier, full Vitest suite with enforced coverage thresholds) plus the production build (see [development](./development.md)).
