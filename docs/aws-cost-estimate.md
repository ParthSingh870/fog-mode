# Fog Mode — AWS Workload & Illustrative Cost Model

**Project:** Fog Mode | **Team:** NeuralNexus | **Hackathon:** AWS Winter Hacks 2026

> [!IMPORTANT]
> **Cost Honesty Rules:**
> 1. All B5 local proofs and integration tests execute on **local Docker emulators** (`DynamoDB Local` + `LocalStack`) at **$0 AWS cloud billing**.
> 2. No live AWS pricing table lookup is performed without network verification; **no cloud dollar prices are invented below**. Official pricing page URLs and exact workload formulas are provided so the human and reviewer can verify current regional rates before publication.

---

## 1. Local Demonstration Cost vs. Hypothetical Cloud Cost

| Category | Current B5 Local Proof (`npm run aws:proof`) | Hypothetical Deployed AWS Architecture (`template.yaml`) |
| --- | --- | --- |
| Compute (`MonitorTick`, `ApiHandler`) | Local Node.js process (`$0` AWS billing) | AWS Lambda (`nodejs22.x`, `256 MB` / `0.25 GB`, ARM/x86_64) |
| Scheduling (`fog-monitor-1m`) | LocalStack `rate(1 minute)` (`$0` AWS billing) | Amazon EventBridge Scheduler |
| Queueing (`fog-monitor` + `fog-monitor-dlq`) | LocalStack SQS (`$0` AWS billing) | Amazon SQS Standard + DLQ |
| Database (`FogMode`) | DynamoDB Local (`$0` AWS billing) | Amazon DynamoDB On-Demand (`PAY_PER_REQUEST`) |
| HTTP Ingress | In-process API handler verification (`$0`) | Amazon API Gateway REST API + CloudWatch Logs |
| External Railway Data (`aws:proof`) | `ScenarioProvider` (`SIMULATED`, `0` calls) | RailRadar API (`<= 500 req/month` free tier, separate SaaS quota) |

---

## 2. Illustrative Cloud Workload Formulas (Per Monitored Window & Per Month)

Let:
- $J$ = active monitored journeys per month
- $H$ = average active monitoring window hours per journey (typical Indian rail corridor check window: $3\text{--}6\text{ hours}$)
- $T_m$ = EventBridge Scheduler tick rate (`1 tick/min` = `60 ticks/hour`, constant **43,200 ticks/month** across 30 days while active, or `0` when schedule paused outside journeys)
- $E_j$ = average actual snapshot evaluations per journey (thanks to adaptive polling intervals of `60 / 30 / 15 / 10 / 5 min`, far fewer than raw 1-min ticks!)
  - Example ($4$-hour journey progressing smoothly `30m -> 15m -> 10m -> 5m`): $E_j \approx 12\text{--}18$ evaluations per journey.
- $A_j$ = alerts emitted per journey (typically $1\text{--}4$: e.g., `WATCH`, `AT_RISK`, `CRITICAL`, optional `REMINDER`)
- $R_j$ = user API reads/mutations per journey (`GET /journeys/:id`, `/risk`, `/history`, `/alternatives`, `POST /acknowledge`, `/stop`: typically $20\text{--}60$ calls per UI session)

### A. EventBridge Scheduler Invocations
$$\text{SchedulerInvocations/month} = 60 \times 24 \times 30 = 43{,}200 \quad (\text{or } H_{\text{active}} \times 60 \text{ if paused when idle})$$

### B. SQS Standard API Requests (`SendMessage` + `ReceiveMessage` + `DeleteMessage`)
- **Per delivered tick:** `1` Send (`Scheduler`) + `1` Receive + `1` Delete = `3` SQS requests.
- **Empty long-poll receives (when worker runs idle with `WaitTimeSeconds = 20`):**
  - Cloud AWS Lambda SQS ESM uses internal long-polling managed by AWS without polling loops visible as user Lambda invocations, while background/worker long polls count as `1` SQS `ReceiveMessage` request every `20 s` ($\sim 129{,}600$/month per single poller thread).
- **DLQ requests:** Only `maxReceiveCount` exceeded poison ticks ($\approx 0$ normal).
$$\text{SQS\_Tick\_Requests/month} \approx 3 \times \text{SchedulerInvocations} + \text{ReceiveOverhead}$$

### C. AWS Lambda (`FogModeMonitorTickFunction` & `FogModeApiFunction`, `256 MB = 0.25 GB`)
- **Monitor Lambda invocations:** Only invoked when SQS delivers ticks (`<= 43,200` invocations/month with `BatchSize = 5`).
  - Assume average handler duration $D_{\text{tick}} \approx 0.25\text{--}0.8\text{ s}$ (DynamoDB queries + snapshot fetch).
  - $\text{Compute GB-s}_{\text{tick}} = \text{Invocations} \times 0.25\text{ GB} \times D_{\text{tick}}$
- **API Lambda invocations:** $J \times (1 + R_j)$ requests/month, average $D_{\text{api}} \approx 0.05\text{--}0.2\text{ s}$.
  - $\text{Compute GB-s}_{\text{api}} = J \times (1 + R_j) \times 0.25\text{ GB} \times D_{\text{api}}$

### D. Amazon DynamoDB (`PAY_PER_REQUEST`, Single-Table `PK/SK` + `GSI1`)
- **Important Transactional Multiplier:** DynamoDB `TransactWriteItems` consumes **2 standard write request units (WRU) per 1 KB item written** (and ConditionCheck items consume `2 WRUs` if transactional check — check current AWS DynamoDB pricing rules for exact transaction accounting).
- **Writes per evaluated journey tick (`commitTickEvaluation`):**
  1. `Journey META` update (`~1.5 KB` -> `2 KB` rounded)
  2. `ACK ConditionCheck` (`1 item`)
  3. `HIST#` put (`~1.5 KB` -> `2 KB`)
  4. `TICK#` put (`< 1 KB`)
  5. Optional `NOTIF#` intent (`~1 KB`)
  - Rough transactional write estimate per active evaluation: $\approx 8\text{--}12\text{ WRUs}$ (including `GSI1` projection write for `ACTIVE` journeys).
  - Skipped due-check ticks with zero due journeys: `1` GSI1 `Query` (`0.5 RRU` eventually consistent / `1 RRU` per 4 KB -> `1 RRU` nominal) + `1` watchdog heartbeat update (`1 WRU`).
- **Outbox & API reads:** Outbox claim + delivery + `DASH#` item ($\approx 4\text{ WRU} + 3\text{ RRU}$ per alert).
- **Storage:** Bounded via `ttl` (`24h` tick markers, `7d` risk history, `600s` alternatives cache, `30d` journey metadata) — for $J = 1{,}000$ journeys/month ($\sim 10\text{--}30\text{ KB}$ peak per journey), total table + GSI1 size stays well under **$0.05\text{ GB}$ (`< 50 MB`)**.

### E. Optional Logging, Networking & External Railway API Costs
- **CloudWatch Logs & API Gateway:** Proportional to invocation count and JSON log volume (keep logs compact/redacted; avoid debug verbose payloads).
- **NAT Gateway:** Not required (`FogModeApiFunction` and `FogModeMonitorTickFunction` do not attach to a private VPC in `template.yaml`, making outbound HTTPS calls to RailRadar/Telegram without NAT hourly charges).
- **External Railway API (Separate from AWS bill):** RailRadar current free quota is **500 requests/monthly cycle** (`150` protected reserve floor -> `350` usable); larger passenger volumes require an upgraded RailRadar plan or direct official feed licensing.

---

## 3. AWS Free Tier vs. Normal On-Demand Distinction

| Service | Always-Free / 12-Month Free-Tier Eligibility Note | After Free Tier / Normal On-Demand | Current Price Status |
| --- | --- | --- | --- |
| AWS Lambda | Always-free tier historically includes `1M` requests + `400,000 GB-s`/month | Per-request + per-GB-second beyond free grant | `[PENDING VERIFICATION]` — https://aws.amazon.com/lambda/pricing/ |
| EventBridge Scheduler | Always-free tier applies to a monthly free invocation allowance | Per-million scheduled invocations beyond grant | `[PENDING VERIFICATION]` — https://aws.amazon.com/eventbridge/pricing/ |
| Amazon SQS | Always-free tier includes monthly free request allowance | Per-million requests (64 KB chunks) | `[PENDING VERIFICATION]` — https://aws.amazon.com/sqs/pricing/ |
| Amazon DynamoDB (On-Demand) | Always-free tier (`25 GB` storage applies primarily to provisioned capacity; verify On-Demand free-tier rules) | Per-million WRU / RRU + GB-month storage (2x WRU for Transactions) | `[PENDING VERIFICATION]` — https://aws.amazon.com/dynamodb/pricing/on-demand/ |
| Amazon API Gateway (REST) | 12-month free tier (`1M` API calls/month during initial 12 months only) | Per-million REST API calls + data transfer out | `[PENDING VERIFICATION]` — https://aws.amazon.com/api-gateway/pricing/ |
| CloudWatch Logs | Always-free ingestion/archival allowance (`5 GB`) | Per-GB ingested + per-GB stored | `[PENDING VERIFICATION]` — https://aws.amazon.com/cloudwatch/pricing/ |

*(Human reviewer should substitute current official regional prices for target region e.g. `ap-south-1` or `us-east-1` from the official URLs above before publishing any dollar figure. Never claim guaranteed zero cost in production.)*
