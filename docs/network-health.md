# Network health panel

The header **Network health** button opens a popover that compares three
sources for the selected network:

| Source | What is measured |
| --- | --- |
| Horizon | Latest ledger sequence, close time, probe latency |
| Soroban RPC | Latest ledger sequence from `getLatestLedger`, probe latency |
| Backend | `/health` reachability, probe latency, reported network |

The backend does not publish a ledger sequence, so its row shows `—` for
latest ledger and close time. Reachability and latency are still useful when
the backend is the only failing source.

## States and thresholds

The highest ledger and newest close time observed across the sources are the
reference. A source is:

- **Current** when it is reachable and within both thresholds.
- **Lagging** when it is at least **5 ledgers** behind the highest ledger, or
  at least **30 seconds** behind the newest ledger close time.
- **Unreachable** when the probe fails, times out, is cancelled, or the
  response is not usable. The row shows the failure reason.

Thresholds are constants in `frontend/src/networkHealth.js`
(`LEDGER_LAG_THRESHOLD`, `SECONDS_LAG_THRESHOLD`). Seconds of lag compare
ledger close timestamps with each other. The browser clock is never used for
the comparison, so clock skew cannot change a verdict.

A Soroban RPC that reports a ledger ahead of Horizon is marked current with a
note that its events may not be available yet. This is common while the RPC is
ahead of the ingestion pipeline.

## Probing

`probeNetworkHealth` is a plain function. It accepts `fetchImpl`, `now`, a
cancellation `signal`, and a timeout, so it can be tested with a fake fetch and
a fake clock. Every request is cancellable and bounded.

`createNetworkHealthMonitor` polls every 30 seconds only while the panel is
open. Polling pauses when the document is hidden, resumes when it becomes
visible, and stops on close or unmount. A network change aborts the in-flight
probe and starts a fresh one, so sources from different networks are never
compared.

The panel does not select endpoints, raise alerts, or change backend URLs.
