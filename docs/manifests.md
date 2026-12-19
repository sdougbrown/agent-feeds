# Manifests Reference

Feed manifests declare the external event sources a session subscribes to. Discovery order:

1. Paths in `AGENT_FEEDS_PATH` (OS path-list separated)
2. The nearest `.agents/feeds/` at or above the working directory (project scope)
3. `$XDG_CONFIG_HOME/agent-feeds/feeds/` (skipped when `AGENT_FEEDS_DEFAULTS=false`)

A path may be a file or a directory (only `.json` files load from directories). Loading is all-or-nothing: a schema error or duplicate name fails the load and names the offending file. A missing path is ignored, not an error.

## Commands as manifest sources

A manifest may also name commands whose stdout is a manifest, poo-style:

```json
{
  "version": 1,
  "commands": [
    ["avenor", "manifest", "feed", "--bind-host=myagent"],
    ["/usr/local/bin/my-feed-broker"]
  ],
  "feeds": {}
}
```

- Commands run once at load, in declaration order, beside the file's own feeds. Bare argv — no shell — with the host environment inherited and stdin not connected. They run in the runner's working directory.
- Each command's stdout is a manifest, checked exactly as a file's: same schema, same duplicate-name rule. A failure names the command by its argv (`command: ["avenor", ...]`); a non-zero exit fails with the command's stderr; the budget is 30 seconds, after which the command is killed.
- Command output may not itself declare `commands` — one level, like poo.
- **User scope only.** A project-scope manifest (`.agents/feeds/`) that declares `commands` fails the load: a committed manifest that runs code executes for everyone who clones the repo. Declare commands in user-scope manifests — `AGENT_FEEDS_PATH` targets or the global config directory — where they are your own hand.

The wrapper-launcher flow this enables: stage one tiny user-scope manifest that names a broker command, and the session's manifests arrive from the command at boot — no temp dirs to manage.

## Scopes

- **Project scope** (`.agents/feeds/`, nearest directory wins walking up from the working directory) is the opt-in: a repo that carries one *offers* feeds to the session — every entry must declare `optional: true`, and a mandatory entry there fails the load naming the file. Nothing runs until the model calls `feeds_subscribe`; that visible call is the opt-in, not ambient process spawns.
- **User scope** (`AGENT_FEEDS_PATH` and the default XDG directory) has no such restriction — always-on feeds are the user's own hand, so they may be mandatory there.

## Envelope

```json
{
  "version": 1,
  "feeds": {
    "<name>": { ... }
  }
}
```

- `version` must be `1`.
- `<name>` must match `^[a-z0-9][a-z0-9_-]*$` and is unique across all loaded manifests.
- Unknown fields are rejected everywhere (top level, entries, filters) — a typo is an error, not a silent no-op.
- JSON only in v1 (YAML/TOML are future work).

## Feed entry fields

| Field | Type | Required | Description |
|---|---|---|---|
| `command` | `string[]` | Yes | Non-empty argv of the long-lived process to run. |
| `description` | `string` | No | Shown in `feeds_status` so the model knows what each feed provides. |
| `env` | `map<string, string>` | No | Added on top of a benign allowlist (`HOME`, `PATH`, ...). See env values below. |
| `restart` | `bool` | No | Default `false`. Restart with exponential backoff (1s doubling to 60s; an attempt up ≥60s resets backoff). |
| `on_idle` | `"wake" \| "hold"` | No | Default `"wake"`. Advisory for adapters: whether an event may start a new run when the session is idle. |
| `max_pending` | `int ≥ 0` | No | Default `16` per feed instance. Overflow drops only that instance's oldest pending event, including on retry. `0` queues nothing. |
| `filter` | `Filter` | No | Screen records before delivery. Exactly one of `question` or `command`. |
| `optional` | `bool` | No | Default `false`. When `true`, the feed does not start with the session; the model starts instances with `feeds_subscribe`. |
| `delivery` | `"steer" \| "followUp"` | No | Push urgency for adapters that inject mid-run (pi): `steer` injects into the current turn, `followUp` (default) queues for the next. Advisory elsewhere. |
| `scope` | `map<string, ScopeField>` | No | Allowed only when `optional: true`. Keys match `^[a-z][a-z0-9_]*$`; each value is `{ "type": "string", "pattern"?: regex }`. |

## Optional feeds (`feeds_subscribe` / `feeds_unsubscribe`)

An `optional: true` feed does not run until the model subscribes:

```json
{
  "version": 1,
  "feeds": {
    "git-feedback": {
      "description": "Review-feedback events for one GitHub pull request.",
      "command": ["git-feedback", "feed"],
      "optional": true,
      "scope": {
        "url": { "type": "string", "pattern": "^https://github\\.com/[^/]+/[^/]+/(pull|issues)/[0-9]+$" }
      },
      "env": { "GIT_FEEDBACK_URL": "scope:url" },
      "restart": true
    }
  }
}
```

- **Starting an instance:** `feeds_subscribe` with `{ "feed": "git-feedback", "scope": { "url": "..." } }`. Scope values are validated against the schema — missing fields, unknown fields, and pattern mismatches are refused.
- **Instance identity:** `feed:<name>` unscoped, `feed:<name>[field=value;...]` with fields sorted by name and values query-escaped, plus `;once` inside the brackets when set. The same feed, scope, and end condition reaches the existing instance; a different one is a different instance.
- **Instance cap:** at most 32 subscribed instances run at once by default (configurable via `FeedRunnerOptions.maxSubscribed`). A subscription above the cap is refused until one is stopped.
- **Stopping:** `feeds_unsubscribe` with the instance ID. Already-queued events are not withdrawn. Resubscribing a stopped instance starts it again.
- **`once`:** an instance started with `once: true` stops itself after its first delivered input; that input still arrives. There is deliberately no `until_job` — see the design decisions in `docs/architecture.md`.
- **Delivery:** each subscription has its own queue. A burst for one `git-feedback` URL cannot evict events for another, even when the sender is the same.
- **Lifetime:** subscriptions live with the runner process. They are not restored across restarts yet.

## Env values

| Form | Resolution |
|---|---|
| literal | Used as-is. |
| `env:NAME` | Required from the host environment; unresolved fails the feed attempt. |
| `env?:NAME` | Optional; omitted when absent. |
| `session:id` | The session's native ID; the feed attempt fails when no session ID is known. |
| `scope:NAME` | The subscription's scope value for NAME; only valid on optional feeds, and NAME must be a declared scope field. |

## Filters

**Question filter** (needs a decision-model hook wired into the runner):

```json
"filter": {
  "question": "Is this new reviewer event rather than the agent's own AI Agent comment?",
  "min_no_probability": 0.7,
  "data": ["author", "body"]
}
```

Phrase the question so **true** means deliver. `min_no_probability` must be > 0.5 and ≤ 1 (default 0.6). The decider receives the nested state `{feed, from, text, data}` (poo #588) where `data` carries only the top-level keys named in the `data` allowlist — an omitted or empty list sends none. The whole state is capped at 16 KiB: oversized state is shortened and still screened, marked `truncated: true`. Fails open: without a decider configured, or when a decider call fails, messages pass through unfiltered.

**Command filter** (external script):

```json
"filter": { "command": ["/path/to/excerpt", "--max", "2000"] }
```

The source JSON record is written to the filter's stdin. Output is JSON records on stdout (one object, an array of objects, or one JSON object per line); empty output drops the record; multiple records fan out. Caps: 1 MiB per record, 4 MiB and 256 records per invocation, 30s timeout. **Fails closed:** any failure suspends the feed, ignoring `restart`, until the session restarts.

## Feed command stdout protocol

One JSON object per line:

```json
{"text": "PR updated", "from": "bot", "data": {"author": "alice", "body": "looks good"}}
```

- `text` is required; `from` is optional; `data` (poo #588) is an optional structured JSON object — the producer's derivation of the event, carried through to delivery and the question filter; `id` is reserved and ignored; unknown fields are ignored; blank lines are skipped.
- `data` that is not a JSON object is a protocol fault. Maximum line length is 1 MiB.
- `image` (poo's `{path, media}` reference) is **degraded, never fatal**: a well-formed reference renders as an escaped `[image: <path>]` marker in the delivery element; a malformed one is stripped. An image line must not fail the attempt — producers advance their cursors on queue, so a faulted attempt loses the message for good.
- Any protocol violation fails the attempt: the process is stopped and restarted per `restart`.

## Delivery element

Events reach the model as untrusted input, with structured data riding inside as an escaped nested element:

```xml
<feed name="inbox" from="bot"><data>{"author":"alice"}</data>PR updated</feed>
```

`&`, `<`, `>`, and `"` are escaped in both attributes and body so payload content cannot close the element.
