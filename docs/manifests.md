# Manifests Reference

Feed manifests declare the external event sources a session subscribes to. Discovery order:

1. Paths in `AGENT_FEEDS_PATH` (OS path-list separated)
2. `$XDG_CONFIG_HOME/agent-feeds/feeds/` (skipped when `AGENT_FEEDS_DEFAULTS=false`)

A path may be a file or a directory (only `.json` files load from directories). Loading is all-or-nothing: a schema error or duplicate name fails the load and names the offending file. A missing path is ignored, not an error.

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
| `max_pending` | `int ≥ 0` | No | Default `16`. Cap on queued undelivered events; past the cap the oldest is dropped unread. `0` queues nothing. |
| `filter` | `Filter` | No | Screen records before delivery. Exactly one of `question` or `command`. |

## Env values

| Form | Resolution |
|---|---|
| literal | Used as-is. |
| `env:NAME` | Required from the host environment; unresolved fails the feed attempt. |
| `env?:NAME` | Optional; omitted when absent. |
| `session:id` | The session's native ID; the feed attempt fails when no session ID is known. |

## Filters

**Question filter** (needs a decision-model hook wired into the runner):

```json
"filter": { "question": "Does this event require action?", "min_no_probability": 0.9 }
```

Phrase the question so **true** means deliver. `min_no_probability` must be > 0.5 and ≤ 1 (default 0.6). Fails open: without a decider configured, or when a decider call fails, messages pass through unfiltered.

**Command filter** (external script):

```json
"filter": { "command": ["/path/to/excerpt", "--max", "2000"] }
```

The source JSON record is written to the filter's stdin. Output is JSON records on stdout (one object, an array of objects, or one JSON object per line); empty output drops the record; multiple records fan out. Caps: 1 MiB per record, 4 MiB and 256 records per invocation, 30s timeout. **Fails closed:** any failure suspends the feed, ignoring `restart`, until the session restarts.

## Feed command stdout protocol

One JSON object per line:

```json
{"text": "PR #42 has a new review comment.", "from": "alice"}
```

- `text` is required; `from` is optional; `id` is reserved and ignored; unknown fields are ignored; blank lines are skipped.
- Maximum line length is 1 MiB.
- `image` is not supported in v1; a line carrying it fails the attempt.
- Any protocol violation fails the attempt: the process is stopped and restarted per `restart`.

## Delivery element

Events reach the model as untrusted input:

```xml
<feed name="inbox" from="alice">PR #42 has a new review comment.</feed>
```

`&`, `<`, `>`, and `"` are escaped in both attributes and body so payload content cannot close the element.
