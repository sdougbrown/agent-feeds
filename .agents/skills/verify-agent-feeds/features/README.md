# Feature map

User-facing features of agent-feeds, each with the drive recipe and the observable
end state that proves it. The verify skill's gates select features by matching
changed files against the `Code paths` globs here — keep the globs tight and update
them in the same change that moves behavior.

- [manifest-discovery.md](manifest-discovery.md) — how manifests are found, scoped, and loaded
- [mcp-delivery.md](mcp-delivery.md) — the MCP tools: status, check, subscribe, unsubscribe
- [hook-injection.md](hook-injection.md) — Claude Code hook-injected feed context
- [in-process-adapters.md](in-process-adapters.md) — OpenCode and Pi in-process delivery
- [marketplace-install.md](marketplace-install.md) — the real Claude Code plugin install from GitHub + npm
