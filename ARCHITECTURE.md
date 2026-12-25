# AgentMesh architecture

## Built for Stellar Meridian 2026

AgentMesh uses Stellar Testnet for agent identity, policy, payment, and audit. Gensyn AXL remains the encrypted transport between independent agents.

## Runtime topology

```text
browser
  └─ Next.js / Express orchestrator
      ├─ Horizon: resolve Stellar agent accounts
      ├─ research-alpha: analyze_token
      ├─ risk-sentinel: score_risk
      └─ execution-node: sign and submit Stellar transaction

AXL node 1 :9002  orchestrator
AXL node 2 :9003  research-alpha  → A2A :8003
AXL node 3 :9004  risk-sentinel   → A2A :8004
AXL node 4 :9005  execution-node  → A2A :8005
```

Each AXL node has an independent ed25519 identity. The Stellar identity is a separate G-address linked to that peer through the account&apos;s `axl.peer_id` data entry.

## Stellar identity and discovery

`STELLAR_AGENT_ACCOUNTS` lists the known testnet G-addresses. The registry loads each account from Horizon and decodes its base64 account data entries. Agent selection uses the resulting role and capability fields; UI labels and AXL routing use `agent.name` and `axl.peer_id`.

`lib/skills/catalogue.ts` is the typed source of truth for skill wire names, required roles, required capabilities, input schemas and result shapes. Agent runners validate registrations against it, and delegated calls use `selectAgentForSkill` to reject unknown or incompatible skills with structured diagnostics listing missing capabilities.

The executor authorizes the upstream peer by resolving the peer ID back to a Stellar account and requiring `agent.role = evaluator`. Updating that account data entry changes the live policy without redeploying the application.

## Atomic execution and audit

An approved execution creates one classic Stellar transaction with four operations:

1. native XLM payment to `STELLAR_EXECUTION_DESTINATION`;
2. `manageData` entry containing the raw 32-byte SHA-256 audit digest;
3. `manageData` entry containing the risk decision and score;
4. `manageData` entry containing a SHA-256 digest of the participant list.

The memo is `agentmesh:<task-id>`. The audit payload hashes the task ID, participants, risk score, decision, outcome, and completion timestamp.

Because payment and audit operations share one envelope, Stellar&apos;s transaction atomicity guarantees that either all operations commit or none do.

## Read-only verification and audit history

Two read-only views consume the same ledger evidence without touching a signing key:

- `lib/stellar/verify.ts` compares a recorded settlement (transaction hash, source,
  destination, amount, ledger, audit key) with Horizon transaction and operation data.
  It returns `verified`, `mismatched`, `pending`, or `unavailable`, plus a per-check
  result, and it only issues GET requests. Paginated operation fixtures keep the check
  deterministic when a transaction has many operations.
- `lib/stellar/audit-history.ts` pages through account operations, keeps a transaction
  whole when its writes straddle a page boundary, and groups AgentMesh `manageData`
  writes by transaction and audit namespace. Missing receipts, deleted entries, and
  unrecognized data names are reported per group instead of being dropped.

Both views use public account information only. A Horizon timeout surfaces as a
temporarily unavailable state rather than an empty result.

## Risk decision policy

Model output is untrusted. `lib/risk/policy.ts` is the only policy used by the Express backend, the AXL agents and the direct fallback. An evaluation needs a numeric score from 0 to 10, a `decision` that agrees with the trusted threshold of 6, a non-empty rationale and a list of factors. Invalid JSON, missing or mistyped fields, conflicting decisions and provider errors are failed evaluations: the task timeline records a fixed reason code, never the provider output, and nothing is settled. Results received over AXL are validated again, and the executor refuses requests without an approved score.

## Security boundaries

- Secret seeds are server-side only and excluded by `.gitignore`.
- Bootstrap writes `.env.local` with filesystem mode `0600` and does not print secrets.
- Every execution explicitly uses `Networks.TESTNET`.
- Public keys are validated with Stellar StrKey before transaction construction.
- Horizon provides sequence numbers, fee data, and the base reserve immediately before signing.
- A read-only preflight confirms that Horizon serves Testnet before anything is signed.
- Mainnet is intentionally unsupported by the current client.

## Task views across browser tabs

Each task has a `revision` that the Express service increases with every event. When a tab creates a task or sees a new revision, it posts the task ID and revision on a same-origin `BroadcastChannel`. Other visible tabs then fetch that task from the API and ignore any response older than what they already show. Prompts, model output, and credentials are never posted.

Notifications only make updates faster. Visible tabs keep polling, so the views still converge if `BroadcastChannel` is unavailable or a message is lost. Hidden tabs stop polling, ignore notifications, and refresh when they become visible. A failed refresh leaves the current view in place.

## Event stream backpressure

`GET /stream/:taskId` writes to a client only while its socket accepts data. When `write()` reports backpressure, frames wait in a per-client queue until `drain`. A client with more than 100 queued live events is disconnected; no event is skipped within a connection, and the browser reconnects and receives the task history again. History replay honors the same backpressure and does not count against the limit. `GET /health` reports `streams`: active clients and tasks, queued and dropped frames, and overflow and error disconnects.

## Failure behavior

- Missing agent accounts stop discovery with a visible event.
- A non-evaluator peer cannot invoke execution.
- Missing or invalid signing configuration fails before submission.
- A settlement preflight failure (malformed amount, missing account, insufficient funds, or unavailable Horizon) produces an `execution.failed` event before signing. See the [runbook](./STELLAR_TESTNET.md#preflight-a-settlement) for its assumptions.
- Horizon rejection produces an `execution.failed` event.
- A rejected risk decision completes without a payment transaction.
- A repeated `POST /tasks` with the same `Idempotency-Key` and payload returns the original task; a changed payload returns `409`. Neither starts a pipeline. Keys are held in memory and clear on restart. See [Idempotent task submission](./README.md#idempotent-task-submission).

## Deployment

Vercel hosts the Next.js UI and proxies task requests and live events to the Express service on Render. Set the Vercel Production variable `BACKEND_URL` to the Render service's base URL and redeploy Vercel when that URL changes.

Render needs `STELLAR_AGENT_ACCOUNTS`, `STELLAR_EXECUTOR_SECRET`, `STELLAR_EXECUTION_DESTINATION`, and either `GROQ_API_KEY` or `ANTHROPIC_API_KEY`. Keep the executor seed and LLM key in Render's environment settings. The [Render Blueprint](./render.yaml) installs the dependencies needed by `pnpm server:start` and checks `/health`.

Check `/health` directly on Render before testing the dashboard. A healthy response is HTTP 200 with `"ok": true`, which only shows that the process is running. Then check `/ready`: HTTP 200 means every required dependency is usable, and HTTP 503 lists each failed check with an action. Keep Render's `healthCheckPath` on `/health`; pointing it at `/ready` would let a Horizon outage restart or block a working service. If Render returns `Service Suspended`, check the service's status and suspension reason in the [Render Dashboard](https://dashboard.render.com/).

Built for **Stellar Meridian 2026**.
