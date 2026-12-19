# Fog Mode — Backend & AWS Infrastructure Guide

*(Companion backend documentation for [`README.md`](../README.md); preserves teammate-owned frontend/replay documentation cleanly.)*

## Purpose

Fog Mode's backend monitors connecting Indian train journeys (`Train A -> Train B @ interchange`) using deterministic TypeScript risk evaluation, adaptive polling, transactional notification outbox persistence, Telegram alerts/acknowledgements, feasible connecting alternatives lookup, and atomic upstream API quota protection.

## Architecture Overview

- **Shared Deterministic Core (`shared/engine/**`):** Pure browser- and Node-safe evaluation (`evaluate.ts`), anti-spam stateful policy (`policy.ts`), adaptive polling (`polling.ts`), alternatives ranking (`alternatives.ts`), and English/Hinglish message templates (`messages.ts`).
- **Repositories (`backend/repositories/**`):** Single-table DynamoDB persistence (`DynamoRepo`, `FogMode`, `PK/SK`, `GSI1`, `ttl`) plus parity `InMemoryRepo` for fast isolated unit testing.
- **Lambda-Compatible Handlers (`backend/handlers/**`):**
  - `api.ts` (`api.apiHandler`): REST API endpoints (`/journeys`, `/health`, summary, risk, history, alternatives, acknowledge, stop, notifications, Telegram link).
  - `monitorTick.ts` (`monitorTick.monitorTickHandler`): SQS consumer with partial batch failure reporting (`ReportBatchItemFailures`).
  - `telegramPoller.ts`: Helper wrapper around `pollTelegramOnce()` (current local workflow runs continuous `workers/telegramWorker.ts`; not wired in `template.yaml`).
- **Workers & Services (`backend/workers/**`, `backend/services/**`):** SQS poller (`sqsWorker.ts`), outbox delivery worker (`outboxWorker.ts`), Telegram long-poller (`telegramWorker.ts`), `ScenarioProvider` / `RecordedProvider` / `LiveRailRadarProvider`, and `ProofRequestGuard`.

## Prerequisites

- **Core Offline Suite & Dev Stack:** Node.js `v22.x` (`22.14.0` verified), npm.
- **Optional Local AWS Emulation (`aws:proof`, `test:ddb`, `test:localstack`):**
  - Docker Desktop running **DynamoDB Local** (`127.0.0.1:8000`) and **LocalStack** (`127.0.0.1:4566` with `SERVICES=sqs,scheduler,lambda,logs`).
  - Optional AWS SAM CLI (`1.175.0` verified) for `sam validate --lint`.
- **No external credentials required** for offline tests, `npm run dev:stack`, or `npm run aws:proof`.

## Data Modes (`SIMULATED`, `RECORDED`, `LIVE`)

| Mode | Source | Requirements | Allowed in `prod`? |
| --- | --- | --- | --- |
| `SIMULATED` | Deterministic synthetic generators (`ScenarioProvider`, `devStack`, `awsProof`) | None (zero keys, zero network) | Blocked |
| `RECORDED` | Gitignored local private fixtures validated via `resolveContainedPrivateSamplePath()` | Private fixtures under `backend/samples/private/` | Blocked |
| `LIVE` | RailRadar API (`LiveRailRadarProvider`, `LiveAlternativesProvider`) | `FOGMODE_ENABLE_LIVE_RAILRADAR=true`, `RAILRADAR_API_KEY`, synced DynamoDB budget (`>= 150` reserve), and active B4 campaign (`<= 40`) in proof mode | Yes |

## Local Verification & Build Commands (Windows CMD)

### 1. Offline Tests & Lambda Bundles (No Docker, No API Keys, Zero Live Quota)
```cmd
npm run typecheck
npm test
npm run build:lambdas
```

### 2. SAM Template Structural Validation (Requires AWS SAM CLI)
```cmd
sam validate --lint --region us-east-1
```

### 3. Opt-In Local Infrastructure Integration Suites (Requires Running Emulators)
```cmd
npm run test:ddb
npm run test:localstack
```

### 4. Opt-In Private Historical Fixture Suite (Requires Private JSON Samples)
```cmd
npm run test:private
```

### 5. Isolated Repeatable End-to-End AWS Proof (`SIMULATED`, Zero `.env` / Keys Needed)
```cmd
npm run aws:proof
npm run aws:proof -- --json
```

**Expected `aws:proof` behavior:** Creates strictly unique `FogMode_proof_<id>`, `fog-monitor-proof-<id>`, `fog-monitor-proof-dlq-<id>`, and `fog-monitor-proof-schedule-<id>`, waits for real LocalStack EventBridge Scheduler delivery into SQS (`~1–75 s`), runs actual SQS polling -> `monitorTick` handler -> risk evaluation -> transactional outbox -> `DashboardSink` -> in-process protected API auth checks -> controlled duplicate replay idempotency, and cleans up all temporary resources without touching existing `FogMode`, `fog-monitor`, `fog-monitor-dlq`, or `fog-monitor-1m`.

## Troubleshooting & Honest Limitations

- **`ECONNREFUSED 127.0.0.1:8000` or `4566`:** Start your local DynamoDB Local / LocalStack Docker containers first. `aws:proof` never auto-starts Docker containers or runs `aws:bootstrap`.
- **Windows `EPERM` symlink test skip:** Unprivileged Windows shells may skip 1 symlink test inside `backend/services/privateSamplePath.test.ts`; run elevated/Developer Mode or Linux/WSL to exercise genuine OS symlink containment.
- **Emulation boundary:** Local `aws:proof` verifies LocalStack Scheduler + SQS + DynamoDB Local + local Node invocation of Lambda-compatible handlers and in-process API calls; it does **not** prove cloud AWS deployment or remote AWS Lambda runtime invocation.
- **Detailed docs:** [`docs/aws-architecture.md`](./aws-architecture.md), [`docs/aws-cost-estimate.md`](./aws-cost-estimate.md), [`docs/api-contract.md`](./api-contract.md), [`docs/algorithm.md`](./algorithm.md), [`scripts/README.md`](../scripts/README.md).
