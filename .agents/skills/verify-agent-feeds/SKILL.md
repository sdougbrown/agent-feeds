---
name: verify-agent-feeds
description: Drive agent-feeds through real harness sessions — Claude Code, Codex, OpenCode, Pi — to prove feed delivery, subscriptions, and hook injection on the actual surfaces. Use before claiming user-facing work is done, and whenever a change touches feed delivery, manifest handling, or an adapter.
---

# Verify agent-feeds

agent-feeds has no single app surface: the runtime (`packages/core`) is exercised
by bun tests, and the user-facing surfaces are **harness sessions** — Claude Code,
Codex, OpenCode, and Pi each consuming the runtime differently. Verification means
driving a real session and proving events reach the model. The harnesses below have
all been driven from this repo with scratch configs; follow the same recipes.

## Launch

The MCP server path (Claude, Codex) and in-process path (OpenCode, Pi) both come
from built packages:

```sh
bun install
bun run build        # tsdown, all packages — dist/ is what sessions load
bun test packages    # runtime tests; run first, failures here mean stop
```

Per drive, stage a scratch dir with a manifest that ticks (events accumulate while
the session works):

```sh
mkdir -p /tmp/opencode/feeds-verify
cat > /tmp/opencode/feeds-verify/feeds.json <<'EOF'
{
  "version": 1,
  "feeds": {
    "verify": {
      "description": "Verification tick source",
      "command": ["node", "-e", "setInterval(() => process.stdout.write(JSON.stringify({text: 'tick from verify', from: 'clock'}) + '\\n'), 500)"],
      "restart": true, "max_pending": 16
    }
  }
}
EOF
```

There is no server to keep alive yourself: the MCP server is spawned by the harness
and the in-process adapters start with the session. Teardown is killing the session
and removing the scratch dir (see Cleanup).

## Doctor

Read-only checks before driving; run the one matching the harness under test:

- **All harnesses:** `bun test packages/core` passes (the runtime the session will
  load), and `ls packages/mcp/dist/index.js packages/opencode/dist/index.js
  packages/pi/dist/index.js` — all built. A stale dist is the most common false
  failure; rebuild if any is missing or older than `src/`.
- **Claude / Codex:** no stale control server holding the well-known state file:
  `test -f ~/.cache/agent-feeds/agent-feeds.json` should usually be false; if a file
  exists, a prior session's server may still be running — `pkill -f
  'packages/mcp/dist/[i]ndex.js'` (bracket trick: the pattern must not match the
  shell's own command line) and remove the file.
- **Claude:** `claude auth status`-style warning is tolerable, but if claude prints
  a login error, stop — the drive needs a signed-in Claude Code.
- **Codex:** `test -f ~/.codex/auth.json` — the scratch `CODEX_HOME` needs it copied
  (see Codex drive).
- **Isolation:** one control server per user is a documented limitation — do not run
  two MCP-hosted sessions concurrently. Drive one harness at a time and clean up
  between.

## Drive

Each recipe launches a real session with scratch configs — no global writes. The
manifest above is the shared fixture.

**Claude Code** (MCP tools + hook injection):

```sh
cat > /tmp/opencode/feeds-verify/mcp-config.json <<EOF
{"mcpServers": {"agent-feeds": {"command": "node",
  "args": ["/home/douglasbrown/Code/agent-feeds/packages/mcp/dist/index.js"],
  "env": {"AGENT_FEEDS_PATH": "/tmp/opencode/feeds-verify/feeds.json",
          "AGENT_FEEDS_DEFAULTS": "false", "AGENT_FEEDS_SESSION_ID": "verify"}}}}
EOF
claude -p "Call feeds_status, then feeds_check. Report each row and event text verbatim." \
  --model haiku --mcp-config /tmp/opencode/feeds-verify/mcp-config.json \
  --allowedTools "mcp__agent-feeds__feeds_status" "mcp__agent-feeds__feeds_check" \
                 "mcp__agent-feeds__feeds_subscribe" "mcp__agent-feeds__feeds_unsubscribe"
```

Hook injection needs a `--settings` file with a `UserPromptSubmit` hook running
`node <repo>/marketplace/plugins/agent-feeds/hooks/drain.mjs`, then:

```sh
claude -p "Quote any <feed> elements injected into your context, verbatim. Do not call tools." \
  --model haiku --mcp-config /tmp/opencode/feeds-verify/mcp-config.json \
  --settings /tmp/opencode/feeds-verify/hooks-settings.json
```

**Codex** (MCP tools and optional live push):

```sh
mkdir -p ~/.cache/agent-feeds-test/codex-home
cp ~/.codex/auth.json ~/.cache/agent-feeds-test/codex-home/auth.json
cat > ~/.cache/agent-feeds-test/codex-home/config.toml <<EOF
model = "gpt-6-luna"
approval_policy = "never"
sandbox_mode = "danger-full-access"
[mcp_servers.agent-feeds]
command = "node"
args = ["/home/douglasbrown/Code/agent-feeds/packages/mcp/dist/index.js"]
env = { AGENT_FEEDS_PATH = "/tmp/opencode/feeds-verify/feeds.json",
        AGENT_FEEDS_DEFAULTS = "false", AGENT_FEEDS_SESSION_ID = "verify" }
EOF
timeout 240 env CODEX_HOME=~/.cache/agent-feeds-test/codex-home \
  codex exec --skip-git-repo-check "Call feeds_status, then feeds_check. Report each row and event text verbatim."
```

For plugin delivery, use the [Codex live drive](features/idle-wake.md#codex-live-push) in an interactive session.

**OpenCode** (in-process adapter, V2 tool registration + push delivery):

```sh
cat > /tmp/opencode/feeds-verify/opencode.json <<'EOF'
{"$schema": "https://opencode.ai/config.json",
 "plugins": ["/home/douglasbrown/Code/agent-feeds/packages/opencode"]}
EOF
timeout 300 env AGENT_FEEDS_PATH=/tmp/opencode/feeds-verify/feeds.json \
  AGENT_FEEDS_DEFAULTS=false \
  opencode run --standalone "Call feeds_status, then feeds_check. Report each row and event text verbatim."
```

Run this from inside the scratch dir — **config discovery follows the launch
directory, not `-w`** — and plugin entries are **package directories**, not file
paths (a file path warns "must be a directory" and silently skips). The config
key is `plugins` (plural) on current OpenCode 2.

Push delivery needs a session that stays alive, so drive it against a served
server instead of `run` (which exits after the turn):

```sh
cd /tmp/opencode/feeds-verify
env AGENT_FEEDS_PATH=$PWD/feeds.json AGENT_FEEDS_DEFAULTS=false \
  opencode serve --port 4201 > server.log 2>&1 &      # background
PW=$(grep -o 'server password .*' server.log | awk '{print $3}')
curl -s -u "opencode:$PW" -X POST localhost:4201/api/session -H 'Content-Type: application/json' -d '{}'   # note the id
curl -s -u "opencode:$PW" -X POST localhost:4201/api/session/<id>/prompt \
  -H 'Content-Type: application/json' -d '{"text":"Run a bash command sleep 8, then WITHOUT calling feeds_check report any <feed> elements that appeared during this turn, verbatim."}'
curl -s -u "opencode:$PW" localhost:4201/api/session/<id>/message    # newest-first transcript
```

The served API uses **basic auth** (`opencode:<server password>`, printed in
`server.log`). A steer-tagged manifest feed must inject its elements mid-turn
(single turn, model quotes them verbatim); a followUp/default feed enqueues
during the busy turn and each event starts its own follow-up turn once the
session goes idle — unprompted assistant turns in the transcript are the idle
wake proof. Post-push `feeds_check` must return "No queued feed events" —
pushes claim delivery. Kill the server when done.

**Pi** (in-process adapter):

```sh
timeout 240 env AGENT_FEEDS_PATH=/tmp/opencode/feeds-verify/feeds.json \
  AGENT_FEEDS_DEFAULTS=false AGENT_FEEDS_SESSION_ID=verify \
  pi -p -e /home/douglasbrown/Code/agent-feeds/packages/pi/dist/index.js \
  "Call feeds_status, then feeds_check. Report each row and event text verbatim."
```

`-e <path>` is the explicit extension flag; it bypasses the project-trust gate that
`-p` cannot answer. Prompt the model to subscribe too when subscription behavior
changed: `"feeds_subscribe to verify's optional feed..."` against a manifest with an
`optional: true` entry.

## Evidence

Capture to `/tmp/opencode/feeds-verify/evidence/` (create it first; it survives
cleanup):

- **Tool results verbatim** — the session transcript output showing
  `feeds_status` rows (feed name, state, queued count) and
  `<feed name="..." from="...">text</feed>` elements from `feeds_check`. The
  `from` field and feed name must match the manifest fixture; a paraphrase is not
  evidence.
- **Hook injection (Claude only)** — the model's reply quoting the injected
  `<feed>` element *without calling tools*, from the second recipe above.
- **Subscription lifecycle** — when touched: `feeds_subscribe` output naming the
  instance ID (`feed:<name>[...]`), a later `feeds_status` row showing that ID, and
  `feeds_unsubscribe` confirmation.
- Side effects observed out-of-band count: the control state file
  (`~/.cache/agent-feeds/agent-feeds.json`) written during a live session, and the
  feed's own child process (`ps aux | grep 'tick from verify'`) while the session
  runs.

Proof standard: the end state is the model **reporting real manifest-driven events
it received through the harness surface** — not tests passing, not the server
running. One clean transcript per harness driven is one proof.

## Cleanup

Kill what the drive started, never by bare name; the bracketed pattern avoids
self-matching:

```sh
pkill -f 'packages/mcp/dist/[i]ndex.js' 2>/dev/null
rm -f ~/.cache/agent-feeds/agent-feeds.json ~/.cache/agent-feeds/spool-*.json
rm -rf /tmp/opencode/feeds-verify
rm -rf ~/.cache/agent-feeds-test   # codex scratch home, if used
```

The OpenCode/Pi in-process runners die with their sessions; `feeds.json`'s tick
children are killed by the runner's `stop()` on session close, but the bracketed
pkill is the backstop. Evidence lives in `/tmp/opencode/feeds-verify/evidence/` —
move it anywhere permanent before the `rm -rf` if it must outlive the run.

## Gates

A proof is required when a change touches these code paths — select features by
matching `git diff --name-only <base>...HEAD` against the feature map's globs:

| Feature | Map file |
|---|---|
| Manifest discovery & scopes | `features/manifest-discovery.md` |
| MCP delivery & subscriptions | `features/mcp-delivery.md` |
| Hook-injected context (Claude) | `features/hook-injection.md` |
| In-process adapters (OpenCode, Pi) | `features/in-process-adapters.md` |
| Marketplace install (Claude Code) | `features/marketplace-install.md` |
| Antigravity sidecar push | `features/antigravity-sidecar.md` |
| Idle wake (open-but-idle sessions) | `features/idle-wake.md` |

A proof passes when the doctor is green, each selected feature's drive reaches its
observable end state (the model reporting real events), and the evidence survives
cleanup. A failed doctor, a missing dist, or a session that cannot isolate (second
MCP session while one is live) blocks the claim — report the blocker, never report
the work as done. When a change cannot be proven through a real session (e.g.
Antigravity or the Codex queue path, which need plugin installs), say so in
the report; passing unit tests do not substitute.

## Gotchas (each one cost a live drive)

- **Node stdin pipes:** `fs.promises.readFile(0)` throws on node 24 and
  `stat`-size-hints pipes as empty — hook scripts must read stdin with
  `fs.readFileSync(0)`. If hook injection silently no-ops, check this first.
- **Boot race:** the hook fires at prompt-submit while the MCP server is still
  starting; `drain.mjs` polls briefly only when the recorded server is <5s old.
- **OpenCode plugin entries are package directories** — a file path warns and
  skips; config discovery follows the launch directory, not `-w`; use
  `--standalone` or the background service's stale config wins.
- **Pi trust:** `-p` cannot answer the project-trust prompt; use `-e <path>`.
- **Claude tool names** are `mcp__agent-feeds__<tool>` — pass each as a separate
  `--allowedTools` value; a comma-separated single value reads as one name.
- **One control server per user is over** — state is session-scoped
  (`agent-feeds-<sessionId>.json`, written when a session's hooks adopt the
  server) and drains are guarded, so two sessions on one machine no longer
  steal each other's events. Codex callers without a session id in their
  hook input keep legacy single-session semantics.
- **Codex cwd poisons npx:** running `codex exec` inside a bun-workspace repo
  without `node_modules/.bin` (e.g. the agent-feeds repo itself) makes
  `npx -y @dougbots/agent-feeds-mcp` exit 127 silently — the MCP server never
  connects and no error reaches the transcript. Run codex drives from a neutral
  cwd (`/tmp/...`).
- **Codex forwards only named variables** to plugin servers. `codex.mcp.json` lists the XDG directories and feed paths.
- **Codex exec needs `--dangerously-bypass-hook-trust`** for plugin hooks to
  fire; without it hooks are silently skipped.

## Maintaining this skill

When a harness delivery path changes, update the matching recipe here in the same
change. When a new user-facing feature ships (new tool, new scope semantics, new
manifest field), add a map file under `features/` with its drive recipe. The map
drifting from the app teaches the next agent wrong — keep it honest.
