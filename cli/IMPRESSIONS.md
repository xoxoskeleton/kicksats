# What counts as one Kicksats impression

**1 impression = one agent thinking-moment where the Kicksats ad was displayed, counted once per `(client_id, ad_id, session_token)`.**

Two install paths produce the same billable unit:

- **VS Code path** (extension): detects a thinking *window* and, once cumulative visible time passes the threshold (`viewThresholdMs`, default 15s), emits one `view_threshold_met` for the ad currently cached in `~/.kicksats/cli-ad.json`.
- **CLI path** (`install.sh` + Claude Code hooks): the `Stop` hook fires once per agent *turn*. `kicksats-bill.mjs` emits one `view_threshold_met` for the same cached ad. The per-session token is derived deterministically from Claude Code's `session_id`, so every turn in one session shares a token.

Both paths POST the identical event to `/api/metrics`:

```
{ event_type: "view_threshold_met", ad_id, client_id, session_token, ts, nonce, visible_ms, view_pct, ln }
```

The server makes them equivalent and non-inflatable:

- **Credit-gate** keys on `(client_id, ad_id, session_token)` - an ad earns at most once per session, no matter how many turns fire, how many surfaces show it, or how many times the hook runs.
- **Nonce dedup** (5-min TTL) drops replays.
- **Budget debit** - for real funded campaigns the dev is paid only from advertiser budget, so credits can never outrun the money in; an exhausted campaign stops billing.

Net: the spinner/statusLine display and the billing always reference the same `ad_id`, and neither the VS Code window nor the CLI turn can be replayed or multi-surfaced into extra sats. The client only proposes; `/api/metrics` decides.
