# Fog Mode AWS cost model

The local demo uses Node, DynamoDB Local and LocalStack. With the local endpoints configured, the proof makes no billable AWS cloud calls. Local machine costs and any emulator subscription are separate. The team has not measured a deployed AWS bill.

## Illustrative 30-day workload

This example uses US East (N. Virginia) pricing examples in USD. It models synthetic traffic. It does not assume that a live railway data plan can support this volume.

- One shared schedule runs every minute for 30 days, giving 43,200 ticks. A tick checks which journeys are due. It does not imply one provider call per journey.
- Assume 1,000 journeys with 21 REST calls each, including polling, giving 21,000 API calls.
- Assume one x86 Lambda invocation per tick and per API call, 256 MB each, averaging 0.5 seconds per tick and 0.1 seconds per API call. Compute is (43,200 × 0.5 + 21,000 × 0.1) × 0.25 = 5,925 GB-seconds.
- Assume 250,000 DynamoDB write request units and 100,000 read request units in total. These are example inputs. Replace them with measured consumption for the table and indexes. Include transaction overhead, item sizes, leases, ACK checks, RISK# and TICK# records, outbox changes and sparse GSI1 updates.

## Selected charges before credits or free allowances

| Component | Example rate and calculation | USD |
|---|---|---:|
| [Lambda compute](https://aws.amazon.com/lambda/pricing/) | 5,925 GB-seconds × 0.0000166667 | 0.09875 |
| [Lambda requests](https://aws.amazon.com/lambda/pricing/) | 64,200 × 0.20 per million | 0.01284 |
| [API Gateway REST](https://aws.amazon.com/api-gateway/pricing/) | 21,000 × 3.50 per million | 0.07350 |
| [DynamoDB Standard on-demand writes](https://aws.amazon.com/dynamodb/pricing/) | 250,000 × 0.625 per million | 0.15625 |
| [DynamoDB Standard on-demand reads](https://aws.amazon.com/dynamodb/pricing/) | 100,000 × 0.125 per million | 0.01250 |
| **Partial subtotal** | **Selected compute and request charges only** | **0.35384** |

## What to add for a deployment estimate

- [EventBridge Scheduler](https://aws.amazon.com/eventbridge/pricing/) — apply the regional invocation rate to 43,200 ticks after accounting for applicable allowances.
- [SQS Standard](https://aws.amazon.com/sqs/pricing/) — one small send, receive and delete per tick gives 129,600 operations before empty polls, retries, batching, payload chunking and dead-letter traffic.
- [CloudWatch](https://aws.amazon.com/cloudwatch/pricing/) — estimate log ingestion and retention separately. Add metrics and alarms if enabled.
- Include database storage, backups, transfer, hosting, extra workers, external providers and taxes where applicable.

Recheck regional prices, account allowances and measured usage in the [AWS Pricing Calculator](https://calculator.aws/) before deployment. The partial subtotal is neither a monthly budget nor an upper bound.
