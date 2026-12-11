# Manifest discovery & scopes

## Sub-features

- `AGENT_FEEDS_PATH` explicit override (files, directories, and streamed paths)
- Project scope: nearest `.agents/feeds/` walking up from cwd, optional-only
- User scope: `$XDG_CONFIG_HOME/agent-feeds/feeds/`, togglable via `AGENT_FEEDS_DEFAULTS=false`
- Manifest-source commands (user scope only), session binding via literal env
- Streamed manifests via bash process substitution

## How to get to it (user POV)

A user commits `.agents/feeds/feeds.json` to a repo or drops a file in the global
config dir, then launches a harness session with the plugin/adapter loaded. Feeds
appear in `feeds_status`; nothing runs until subscribed (project scope) or
immediately (user-scope mandatory feeds).

## Driving it with OpenCode (cheapest harness for discovery)

Discovery loads at runner boot inside the session, so this is driven by launching
with different staged trees and asking the model to run `feeds_status`:

```sh
mkdir -p /tmp/opencode/feeds-verify/repo/.agents/feeds
cat > /tmp/opencode/feeds-verify/repo/.agents/feeds/feeds.json <<'EOF'
{"version": 1, "feeds": {"offered": {
  "description": "Offered project feed",
  "command": ["node", "-e", "setInterval(() => process.stdout.write(JSON.stringify({text:'project tick'}) + '\\n'), 500)"],
  "optional": true, "max_pending": 8}}}
EOF
# Launch opencode from /tmp/opencode/feeds-verify/repo with AGENT_FEEDS_DEFAULTS=false,
# prompt: "Call feeds_status. Report verbatim whether the 'offered' feed appears and its state."
```

## Observable end state

`feeds_status` in a live session shows: a project-scope feed as `stopped` (an offer,
not a running process); a user-scope mandatory feed as `running`; a project manifest
declaring a mandatory feed or `commands` fails the load with the file named in the
error the session reports. Env-var binding proven by a feed echoing `session:id`
resolving to `AGENT_FEEDS_SESSION_ID`.

## Code paths

- `packages/core/src/manifest.ts` — discovery, scope rules, commands, validation
- `packages/core/src/env.ts` — `session:id` / `scope:` / literal resolution
- `packages/core/test/manifest.test.ts`, `packages/core/test/env.test.ts`

## Gotchas

- The nearest `.agents/feeds/` wins walking up; parent repos never leak in.
- Duplicate feed names across scopes fail the load naming both files.
- Commands are rejected in project scope (a committed manifest must never run code
  for everyone who clones).
- `AGENT_FEEDS_PATH=<(broker)` works because any non-directory path reads as one
  manifest — this is the process-substitution injection path.
