import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Offline structural CloudFormation/SAM verifier for `template.yaml`.
 *
 * Honest scope boundary:
 * - No third-party YAML library is listed in `package.json`, and installing new packages or altering
 *   `package-lock.json` is excluded in B5.
 * - Therefore this file implements a strict indentation-scoped CloudFormation YAML tree parser
 *   covering mappings, sequences, scalars, comments, and `!Ref` / `!GetAtt` / `!Sub` intrinsic tags,
 *   failing loudly on unexpected syntax rather than scanning raw text with fragile regexes.
 * - Full YAML 1.2 + AWS SAM macro transform compliance remains verified separately via `sam validate --lint`.
 */

type YamlValue =
  | string
  | number
  | boolean
  | null
  | { '!Ref': string }
  | { '!GetAtt': string }
  | { '!Sub': string }
  | YamlValue[]
  | { [key: string]: YamlValue };

interface LineToken {
  indent: number;
  text: string;
  lineNo: number;
}

function parseScalar(raw: string): YamlValue {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null' || trimmed === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('!Ref ')) return { '!Ref': trimmed.slice(5).trim() };
  if (trimmed.startsWith('!GetAtt ')) return { '!GetAtt': trimmed.slice(8).trim() };
  if (trimmed.startsWith('!Sub ')) {
    const inner = trimmed.slice(5).trim();
    const unquoted =
      (inner.startsWith("'") && inner.endsWith("'")) ||
      (inner.startsWith('"') && inner.endsWith('"'))
        ? inner.slice(1, -1)
        : inner;
    return { '!Sub': unquoted };
  }
  return trimmed;
}

function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || line[i - 1] === ' ')) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTemplateYamlSubset(content: string): Record<string, YamlValue> {
  const rawLines = content.split(/\r?\n/);
  const tokens: LineToken[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const cleaned = stripYamlComment(rawLines[i]!).replace(/\s+$/, '');
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    tokens.push({ indent, text: cleaned.trimStart(), lineNo: i + 1 });
  }

  function parseBlock(idx: number, minIndent: number): [YamlValue, number] {
    if (idx >= tokens.length) return [{}, idx];
    const first = tokens[idx]!;
    if (first.text.startsWith('- ') || first.text === '-') {
      return parseSequence(idx, first.indent);
    }
    return parseMapping(idx, first.indent);
  }

  function parseSequence(idx: number, seqIndent: number): [YamlValue[], number] {
    const items: YamlValue[] = [];
    let i = idx;
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (tok.indent < seqIndent) break;
      if (tok.indent > seqIndent) {
        throw new Error(`Unexpected sequence indentation at line ${tok.lineNo}`);
      }
      if (!tok.text.startsWith('-')) break;

      const rest = tok.text.slice(1).trim();
      if (!rest) {
        const [child, nextIdx] = parseBlock(i + 1, seqIndent + 1);
        items.push(child);
        i = nextIdx;
        continue;
      }

      const colonIdx = rest.indexOf(':');
      if (
        colonIdx > 0 &&
        !rest.startsWith("'") &&
        !rest.startsWith('"') &&
        (colonIdx === rest.length - 1 || rest[colonIdx + 1] === ' ')
      ) {
        // Inline mapping object starting on sequence dash, e.g. `- AttributeName: PK`
        const obj: Record<string, YamlValue> = {};
        const key = rest.slice(0, colonIdx).trim();
        const valRaw = rest.slice(colonIdx + 1).trim();
        const itemPropIndent = tok.indent + 2;

        if (!valRaw) {
          const [nestedVal, nextIdx] = parseBlock(i + 1, itemPropIndent);
          obj[key] = nestedVal;
          i = nextIdx;
        } else {
          obj[key] = parseScalar(valRaw);
          i += 1;
        }

        while (i < tokens.length && tokens[i]!.indent >= itemPropIndent) {
          const t2 = tokens[i]!;
          if (t2.indent === seqIndent && t2.text.startsWith('-')) break;
          if (t2.text.startsWith('-')) {
            throw new Error(`Unexpected nested sequence item at line ${t2.lineNo}`);
          }
          const [extraMap, nextIdx] = parseMapping(i, t2.indent);
          Object.assign(obj, extraMap as Record<string, YamlValue>);
          i = nextIdx;
        }
        items.push(obj);
      } else {
        items.push(parseScalar(rest));
        i += 1;
      }
    }
    return [items, i];
  }

  function parseMapping(idx: number, mapIndent: number): [Record<string, YamlValue>, number] {
    const obj: Record<string, YamlValue> = {};
    let i = idx;
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (tok.indent < mapIndent) break;
      if (tok.indent > mapIndent) {
        throw new Error(`Unexpected mapping indentation at line ${tok.lineNo}: "${tok.text}"`);
      }
      if (tok.text.startsWith('- ') || tok.text === '-') break;

      const colonIdx = tok.text.indexOf(':');
      if (colonIdx <= 0) {
        throw new Error(`Expected key:value mapping at line ${tok.lineNo}: "${tok.text}"`);
      }
      const key = tok.text.slice(0, colonIdx).trim();
      const valRaw = tok.text.slice(colonIdx + 1).trim();

      if (!valRaw) {
        const nextTok = tokens[i + 1];
        if (!nextTok || nextTok.indent < mapIndent) {
          obj[key] = {};
          i += 1;
        } else if (nextTok.indent === mapIndent && !nextTok.text.startsWith('-')) {
          obj[key] = {};
          i += 1;
        } else {
          const [child, nextIdx] = parseBlock(i + 1, nextTok.indent);
          obj[key] = child;
          i = nextIdx;
        }
      } else {
        obj[key] = parseScalar(valRaw);
        i += 1;
      }
    }
    return [obj, i];
  }

  const [root, endIdx] = parseMapping(0, 0);
  if (endIdx !== tokens.length) {
    throw new Error(`Failed parsing template.yaml completely (stopped at token ${endIdx})`);
  }
  return root;
}

describe('AWS SAM template.yaml structural & security assertions (B5)', () => {
  const templatePath = path.resolve(process.cwd(), 'template.yaml');
  const rawTemplate = readFileSync(templatePath, 'utf8');
  const doc = parseTemplateYamlSubset(rawTemplate) as Record<string, any>;

  it('declares expected runtime globals, parameters, and safe local/prod credential defaults', () => {
    expect(doc.Transform).toBe('AWS::Serverless-2016-10-31');
    expect(doc.Globals.Function.Runtime).toBe('nodejs22.x');
    expect(doc.Globals.Function.Environment.Variables.FOGMODE_STORAGE).toBe('dynamodb');
    expect(doc.Globals.Function.Environment.Variables.FOGMODE_ENABLE_LIVE_RAILRADAR).toEqual({
      '!Ref': 'EnableLiveRailRadar',
    });

    // Security: no hardcoded secrets or auto-enabled live/cloud defaults
    expect(doc.Parameters.FogModeProvider.Default).toBe('simulated');
    expect(doc.Parameters.EnableLiveRailRadar.Default).toBe('false');
    expect(doc.Parameters.AllowAwsCloud.Default).toBe('false');
    expect(doc.Parameters.RailRadarApiKey.NoEcho).toBe(true);
    expect(doc.Parameters.RailRadarApiKey.Default).toBe('');
    expect(doc.Parameters.TelegramBotToken.NoEcho).toBe(true);
    expect(doc.Parameters.TelegramBotToken.Default).toBe('');

    expect(rawTemplate).not.toMatch(/\brr_[A-Za-z0-9_-]{12,}\b/);
    expect(rawTemplate).not.toMatch(/\b\d{6,12}:[A-Za-z0-9_-]{20,}\b/);
    expect(rawTemplate).not.toMatch(/\bAKIA[0-9A-Z]{16}\b/);
  });

  it('declares DynamoDB single-table PK/SK, GSI1, and TTL specification', () => {
    const table = doc.Resources.FogModeTable;
    expect(table.Type).toBe('AWS::DynamoDB::Table');
    expect(table.Properties.BillingMode).toBe('PAY_PER_REQUEST');
    expect(table.Properties.KeySchema).toEqual([
      { AttributeName: 'PK', KeyType: 'HASH' },
      { AttributeName: 'SK', KeyType: 'RANGE' },
    ]);
    expect(table.Properties.AttributeDefinitions).toEqual([
      { AttributeName: 'PK', AttributeType: 'S' },
      { AttributeName: 'SK', AttributeType: 'S' },
      { AttributeName: 'gsi1pk', AttributeType: 'S' },
      { AttributeName: 'gsi1sk', AttributeType: 'S' },
    ]);
    expect(table.Properties.GlobalSecondaryIndexes).toEqual([
      {
        IndexName: 'GSI1',
        KeySchema: [
          { AttributeName: 'gsi1pk', KeyType: 'HASH' },
          { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'ALL' },
      },
    ]);
    expect(table.Properties.TimeToLiveSpecification).toEqual({
      AttributeName: 'ttl',
      Enabled: true,
    });
  });

  it('declares SQS main queue, DLQ, RedrivePolicy (maxReceiveCount=3), EventBridge Scheduler, and IAM boundaries', () => {
    const dlq = doc.Resources.FogMonitorDLQ;
    expect(dlq.Type).toBe('AWS::SQS::Queue');
    expect(dlq.Properties.QueueName).toBe('fog-monitor-dlq');
    expect(dlq.Properties.MessageRetentionPeriod).toBe(1209600);

    const queue = doc.Resources.FogMonitorQueue;
    expect(queue.Type).toBe('AWS::SQS::Queue');
    expect(queue.Properties.QueueName).toBe('fog-monitor');
    expect(queue.Properties.RedrivePolicy).toEqual({
      deadLetterTargetArn: { '!GetAtt': 'FogMonitorDLQ.Arn' },
      maxReceiveCount: 3,
    });

    const role = doc.Resources.FogMonitorSchedulerRole;
    expect(role.Type).toBe('AWS::IAM::Role');
    expect(role.Properties.AssumeRolePolicyDocument.Statement[0]).toMatchObject({
      Effect: 'Allow',
      Principal: { Service: 'scheduler.amazonaws.com' },
      Action: 'sts:AssumeRole',
    });
    expect(role.Properties.Policies[0].PolicyDocument.Statement[0]).toEqual({
      Effect: 'Allow',
      Action: ['sqs:SendMessage'],
      Resource: { '!GetAtt': 'FogMonitorQueue.Arn' },
    });

    const schedule = doc.Resources.FogMonitorSchedule;
    expect(schedule.Type).toBe('AWS::Scheduler::Schedule');
    expect(schedule.Properties.Name).toBe('fog-monitor-1m');
    expect(schedule.Properties.ScheduleExpression).toBe('rate(1 minute)');
    expect(schedule.Properties.Target.Arn).toEqual({ '!GetAtt': 'FogMonitorQueue.Arn' });
    expect(schedule.Properties.Target.RoleArn).toEqual({ '!GetAtt': 'FogMonitorSchedulerRole.Arn' });
    const parsedInput = JSON.parse(schedule.Properties.Target.Input);
    expect(parsedInput.type).toBe('MONITOR_TICK');
    expect(parsedInput.tickId).toBe('<aws.scheduler.execution-id>');
    expect(parsedInput.scheduledAt).toBe('<aws.scheduler.scheduled-time>');
  });

  it('declares Lambda handlers, SQS event source mapping, API routes, and least-privilege policies without wildcard resources', () => {
    const apiFn = doc.Resources.FogModeApiFunction;
    expect(apiFn.Type).toBe('AWS::Serverless::Function');
    expect(apiFn.Properties.CodeUri).toBe('dist/lambdas/');
    expect(apiFn.Properties.Handler).toBe('api.apiHandler');

    const apiRoutes = Object.values(apiFn.Properties.Events).map((ev: any) => ({
      path: ev.Properties.Path,
      method: ev.Properties.Method,
    }));
    expect(apiRoutes).toEqual(
      expect.arrayContaining([
        { path: '/journeys', method: 'post' },
        { path: '/journeys/{id}', method: 'get' },
        { path: '/journeys/{id}/history', method: 'get' },
        { path: '/journeys/{id}/risk', method: 'get' },
        { path: '/journeys/{id}/alternatives', method: 'get' },
        { path: '/journeys/{id}/acknowledge', method: 'post' },
        { path: '/journeys/{id}/stop', method: 'post' },
        { path: '/journeys/{id}/notifications', method: 'get' },
        { path: '/journeys/{id}/telegram/link', method: 'post' },
        { path: '/health', method: 'get' },
      ])
    );

    const tickFn = doc.Resources.FogModeMonitorTickFunction;
    expect(tickFn.Type).toBe('AWS::Serverless::Function');
    expect(tickFn.Properties.CodeUri).toBe('dist/lambdas/');
    expect(tickFn.Properties.Handler).toBe('monitorTick.monitorTickHandler');
    expect(tickFn.Properties.Events.MonitorTickSQS).toEqual({
      Type: 'SQS',
      Properties: {
        Queue: { '!GetAtt': 'FogMonitorQueue.Arn' },
        BatchSize: 5,
        FunctionResponseTypes: ['ReportBatchItemFailures'],
      },
    });

    // Verify neither Lambda policy grants wildcard `*` resources or unrelated cloud permissions
    const allStatements = [
      ...apiFn.Properties.Policies.filter((p: any) => p.Statement).flatMap((p: any) => p.Statement),
      ...tickFn.Properties.Policies.filter((p: any) => p.Statement).flatMap((p: any) => p.Statement),
    ];
    for (const stmt of allStatements) {
      const resources = Array.isArray(stmt.Resource) ? stmt.Resource : [stmt.Resource];
      expect(resources).not.toContain('*');
    }
  });
});
