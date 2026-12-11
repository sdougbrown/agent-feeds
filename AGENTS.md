# AGENTS.md

agent-feeds — manifest-driven external event sources for agent harness sessions.

## Concept

A feed is a long-lived external command pushing JSON-line events into an agent session, delivered as `<feed name="..." from="...">` elements treated as untrusted input. The concept and manifest schema derive from poo's feeds; the packaging and adapter patterns follow avenor's `packages/` + `marketplace/` structure.

Read `docs/architecture.md` first; `docs/manifests.md` is the schema contract; `docs/adapters.md` maps delivery per harness and lists unverified gaps.

## Layout

- `packages/core` — the only place harness-agnostic runtime logic lives (manifests, protocol, runner, filters, queues, control server). Zero runtime dependencies.
- `packages/mcp` — stdio MCP server wrapping core; hosts the runner and the loopback control server. Consumed by the Claude/Codex/Antigravity plugin.
- `packages/pi`, `packages/opencode` — in-process adapters embedding the runner directly.
- `marketplace/plugins/agent-feeds` — distribution shell: all harness plugin manifests side by side, plus `hooks/` (drain scripts) and `sidecars/` (Antigravity push). Hook scripts are dependency-free `.mjs` using plain `fetch` — keep them that way.

## Conventions

- Manifest keys are snake_case (`on_idle`, `max_pending`, `min_no_probability`); internal TS types are camelCase. Loaders translate; never leak snake_case into core types.
- Unknown manifest fields are rejected, never ignored. Validation errors name the offending file.
- Delivery is poll-only as the floor; push/injection is added where a harness proves it. Never let an adapter break the `feeds_check` drain contract.
- Fails-open vs fails-closed is not symmetric: question filters fail open, command filters fail closed (suspend). Preserve this.
- Hook scripts exit 0 on every non-error path; a missing control server must never block a session.

## Commands

- `bun install`
- `bun test packages` — core tests (runner, protocol, manifests, env, control)
- `bun run build` — tsdown, all packages
- `bun run typecheck`

## Verification

App verification: run `.agents/skills/verify-agent-feeds/SKILL.md` before claiming
user-facing work is done — drives real harness sessions per the feature map.

## Before shipping an adapter

`docs/adapters.md` lists the live-drive each adapter still owes. Do not mark an adapter working until its harness has actually delivered an event end to end.
