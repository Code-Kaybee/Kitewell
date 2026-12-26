# Contributing to Kitewell

Thanks for helping grow Kitewell. This monorepo has three contribution surfaces:

| Area | Path | Typical skills |
|------|------|----------------|
| Frontend | `frontend/` | React, Freighter, Vite |
| Backend | `backend/` | Node, Express, Horizon |
| Contracts | `contracts/` | Rust, Soroban |

## Local setup

One command checks Node 22.13+, Rust, the `wasm32v1-none` target and Stellar CLI
25.2+, creates `backend/.env` and `frontend/.env` from the examples without
overwriting existing files, and installs nothing secretly:

```bash
bash scripts/dev-bootstrap.sh
npm install
npm run dev:backend   # :8787
npm run dev:frontend  # :5173
```

To also build the Wasm, create a funded Testnet identity, deploy the registry,
run `init(admin)` and write `KITEWELL_CONTRACT_ID` into `backend/.env`, use
`bash scripts/dev-bootstrap.sh --deploy`. Add `--dry-run` to print the actions
without changes. The script needs bash (Linux, macOS, Windows Git Bash/WSL).

Manual fallback: copy `backend/.env.example` to `backend/.env` and
`frontend/.env.example` to `frontend/.env`, then run `npm install` and the two
dev commands. For a manual contract deploy, follow
[contracts/README.md](./contracts/README.md).

Contract tests (same workspace command CI runs):

```bash
cargo test --manifest-path contracts/Cargo.toml --workspace --locked
```

## Frontend flow tests

Write mounted flow tests as `frontend/src/*.test.jsx`. The Vitest config also
keeps existing `*.test.js` node tests. Add `// @vitest-environment jsdom` for
components that only need a DOM. A flow using the Stellar SDK's signing code can
create a JSDOM window in the node environment before importing `renderFlow`;
this keeps the SDK's byte arrays in one JavaScript realm.

Use `renderFlow` in `frontend/src/test-harness/renderFlow.jsx` to mount a
component and drive labelled fields, buttons, selects, and keys. Build a fresh
`createMockWallet()` and `createScriptedNetwork()` for each test, install the
network's fetch interceptor, and restore it after the test. The network rejects
unknown URLs, validates signed XDR and sequence numbers, and offers `script()`
for one-off responses, errors, and delays. Put shared addresses and assets in
`test-harness/fixtures.js`; use fixed time when a transaction includes time
bounds. Do not use a live wallet or public Horizon/RPC endpoints in flow tests.

```bash
npm test -w frontend -- .test.jsx                 # mounted DOM flows
npm test -w frontend -- --exclude '**/*.test.jsx' # node tests
```

## Per-file coverage ratchet

CI runs frontend coverage with Vitest's V8 provider, backend coverage with
`c8`/Node 22.13's V8 coverage, and contract coverage with `cargo llvm-cov`.
It normalizes line counts for each source file, uploads the three raw reports,
and fails when a changed existing file drops more than two percentage points
below its baseline. A new covered source file must reach 20% line coverage.
The report and line coverage must be reviewed together; this is not a global
percentage target.

Run the reports locally and intentionally refresh the committed baseline after
reviewing the results:

```bash
npm ci
npm run test:coverage -w frontend
npm run test:coverage -w backend
cargo llvm-cov --manifest-path contracts/Cargo.toml --workspace --json --output-path coverage/contracts.json
npm run coverage:baseline
```

The baseline lives at `coverage/baseline.json`. CI compares only source files
listed by `git diff` for the pull request, and skips deleted or renamed-away
paths. Frontend test files and harness files are excluded from coverage.

## PR guidelines

1. One issue per PR when possible
2. Label the area in the PR title: `[frontend]`, `[backend]`, `[contract]`
3. Run the relevant checks (`npm run lint`, `npm run build`, `cargo test`)
4. Keep user signing in Freighter. The optional fee-bump service may hold only its own sponsor key; see [SECURITY.md](./SECURITY.md).

## Wave maintainer checklist

How maintainers run Kitewell during a [Stellar Wave](https://docs.drips.network/wave/maintainers/participating-in-a-wave/) week — from seeding issues to reviewing PRs and paying out points.

Docs: [Participating in a Wave](https://docs.drips.network/wave/maintainers/participating-in-a-wave/)

### 1. Before the Wave — add issues to Drips

- [ ] Apply the **whole** `kitewell` repo to Stellar Wave (not three separate repos) and describe the layers as Frontend + Backend + Smart Contract in the application notes
- [ ] Create GitHub issues from [docs/wave-backlog.md](./docs/wave-backlog.md) — keep one goal per issue
- [ ] Add each issue to Drips with a **complexity** (Trivial / Medium / High) and the `stellar-wave` label, plus an area label: `good first issue`, `frontend`, `backend`, `contract`, or `documentation`
- [ ] Write acceptance criteria as checkboxes so contributors (and reviewers) know when an issue is done
- [ ] Pin or link the issue list in the README so newcomers land on scoped work

### 2. During the Wave week — review PRs

- [ ] Assign issues quickly so contributors don't duplicate work
- [ ] Check the PR title carries the area label: `[frontend]`, `[backend]`, `[contract]` (or `[docs]`)
- [ ] Verify acceptance criteria box-by-box against the linked issue; one issue per PR when possible
- [ ] Run the relevant checks before approving: `npm run lint`, `npm test`, `npm run build`, and `cargo test` for contract changes
- [ ] Confirm user keys stay in Freighter and the optional backend sponsor signs only an eligible outer fee-bump envelope
- [ ] Leave review comments in the PR, not in chat, so decisions stay on the record

### 3. Before the Wave ends — merge and resolve

> **Tip:** merge (or resolve) PRs and issues **before the Wave ends** — work only counts toward contributor points once it is merged/resolved in Drips.

- [ ] Triage open PRs by Wave deadline and prioritize small, ready-to-merge ones
- [ ] Merge accepted PRs and close the linked issues so Drips can attribute the work
- [ ] Mark unresolved issues as carried over to the next Wave in [docs/wave-backlog.md](./docs/wave-backlog.md)
- [ ] Thank contributors in the merge commit or release notes 🪁

Full maintainer guide: https://docs.drips.network/wave/maintainers/participating-in-a-wave/

## Code of conduct

See [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).

## Accessibility manual checklist (screen-reader verification)

Run these steps before merging a UI change. Automated axe checks run in
`npm test -w frontend` (`*.a11y.test.js`), but they do not replace a screen
reader pass.

- [ ] Tab through the page with VoiceOver (macOS) or NVDA (Windows): every control has a spoken name.
- [ ] Use Arrow keys, Home and End on the tab bar: the selected tab changes and focus moves to the panel heading.
- [ ] Submit each form with an error: the error is announced once and is linked to its field.
- [ ] Open and close every dialog with keyboard only: focus stays inside, Escape cancels, focus returns to the opener (or a sensible fallback if the opener is gone).
- [ ] Confirm that success and failure notices are announced in the polite and assertive channels.
- [ ] Enable "Reduce motion" in the OS: the spinner and animations stop.
- [ ] Check that status colours (badges, row highlights) also have text or an icon alternative.
- [ ] Verify text and control contrast meets WCAG AA (4.5:1 for normal text, 3:1 for large text and UI controls).
