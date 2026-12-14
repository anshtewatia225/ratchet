# ADR 0009: Server-Sent Events for live updates

**Status:** accepted

## Context
The dashboard needs live run, step and worker updates. The traffic is one-way: server to browser.
Writes (start, cancel, approve, fork) are ordinary HTTP requests.

## Decision
SSE endpoints fed by Postgres `LISTEN/NOTIFY`. Each per-run event carries `id: <seq>`, so a
reconnecting browser sends `Last-Event-ID` and the server replays from the log before streaming
live. The global stream sends invalidation hints, and the dashboard refetches through TanStack
Query.

## Alternatives
- **WebSockets.** Two-way, which is not needed. No built-in reconnect or resume; both would be
  built by hand.
- **Polling.** Simple, and kept as the correctness fallback, but slower to show a kill and
  takeover in the demo.

## Consequences
- Resume after reconnect is exact because the stream is the log itself (API test covers it).
- Plain HTTP: works through proxies and in dev via the Vite proxy.
- Notifications are hints. Losing one only delays a refresh.
