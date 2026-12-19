import { pathToFileURL } from 'node:url';
import {
  formatAwsProofHumanReport,
  redactProofMessage,
  runAwsProof,
} from '../backend/services/awsProof';

export interface ParsedAwsProofArgs {
  json: boolean;
  ddbEndpoint?: string;
  localstackEndpoint?: string;
  schedulerTimeoutMs?: number;
}

export function parseAwsProofArgs(argv: string[]): ParsedAwsProofArgs {
  const parsed: ParsedAwsProofArgs = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = (argv[i] ?? '').trim();
    const next = argv[i + 1];
    if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--ddb-endpoint' && next !== undefined) {
      parsed.ddbEndpoint = next.trim();
      i++;
    } else if (arg === '--localstack-endpoint' && next !== undefined) {
      parsed.localstackEndpoint = next.trim();
      i++;
    } else if (arg === '--scheduler-timeout-ms' && next !== undefined) {
      const n = Number(next);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid --scheduler-timeout-ms value: "${next}"`);
      }
      parsed.schedulerTimeoutMs = n;
      i++;
    } else if (arg.length > 0) {
      throw new Error(`Unknown aws:proof argument "${arg}". Supported: --json, --ddb-endpoint, --localstack-endpoint, --scheduler-timeout-ms`);
    }
  }
  return parsed;
}

async function main(): Promise<void> {
  const opts = parseAwsProofArgs(process.argv.slice(2));
  const controller = new AbortController();

  const onSig = (sig: string) => {
    if (!controller.signal.aborted) {
      if (!opts.json) {
        console.error(`\nReceived ${sig}; aborting wait and cleaning up isolated proof resources...`);
      }
      controller.abort();
    }
  };
  process.on('SIGINT', () => onSig('SIGINT'));
  process.on('SIGTERM', () => onSig('SIGTERM'));

  const report = await runAwsProof({
    ddbEndpoint: opts.ddbEndpoint,
    localstackEndpoint: opts.localstackEndpoint,
    schedulerTimeoutMs: opts.schedulerTimeoutMs,
    signal: controller.signal,
  });

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatAwsProofHumanReport(report));
  }

  if (report.overallResult !== 'PASS') {
    process.exit(1);
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error('AWS proof aborted:', redactProofMessage(err));
    process.exit(1);
  });
}
