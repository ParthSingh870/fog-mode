import {
  CreateTableCommand,
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  UpdateTimeToLiveCommand,
  type AttributeDefinition,
  type DynamoDBClient,
  type GlobalSecondaryIndexDescription,
  type KeySchemaElement,
} from '@aws-sdk/client-dynamodb';

export const DEFAULT_TABLE_NAME = 'FogMode';

function isErrorNamed(err: unknown, name: string): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === name;
}

function hasKeySchema(
  schema: KeySchemaElement[] | undefined,
  hashName: string,
  rangeName: string
): boolean {
  if (!schema || schema.length !== 2) return false;
  const hash = schema.find((k) => k.AttributeName === hashName && k.KeyType === 'HASH');
  const range = schema.find((k) => k.AttributeName === rangeName && k.KeyType === 'RANGE');
  return Boolean(hash && range);
}

function hasStringAttr(defs: AttributeDefinition[] | undefined, name: string): boolean {
  return Boolean(defs?.some((d) => d.AttributeName === name && d.AttributeType === 'S'));
}

function validateTableShape(params: {
  tableName: string;
  keySchema?: KeySchemaElement[];
  attrDefs?: AttributeDefinition[];
  gsis?: GlobalSecondaryIndexDescription[];
}): void {
  const { tableName, keySchema, attrDefs, gsis } = params;
  if (!hasKeySchema(keySchema, 'PK', 'SK')) {
    throw new Error(`Table "${tableName}" has invalid primary KeySchema (expected PK HASH, SK RANGE).`);
  }
  if (
    !hasStringAttr(attrDefs, 'PK') ||
    !hasStringAttr(attrDefs, 'SK') ||
    !hasStringAttr(attrDefs, 'gsi1pk') ||
    !hasStringAttr(attrDefs, 'gsi1sk')
  ) {
    throw new Error(`Table "${tableName}" is missing expected string AttributeDefinitions.`);
  }

  const gsi1 = gsis?.find((g) => g.IndexName === 'GSI1');
  if (!gsi1 || !hasKeySchema(gsi1.KeySchema, 'gsi1pk', 'gsi1sk')) {
    throw new Error(`Table "${tableName}" is missing expected GSI1 (gsi1pk HASH, gsi1sk RANGE).`);
  }
}

async function waitForActive(client: DynamoDBClient, tableName: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const desc = await client.send(new DescribeTableCommand({ TableName: tableName }));
    if (desc.Table?.TableStatus === 'ACTIVE') {
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for table "${tableName}" to become ACTIVE.`);
}

async function ensureTtlEnabled(client: DynamoDBClient, tableName: string): Promise<boolean> {
  const ttlDesc = await client.send(new DescribeTimeToLiveCommand({ TableName: tableName }));
  const status = ttlDesc.TimeToLiveDescription?.TimeToLiveStatus;
  const attr = ttlDesc.TimeToLiveDescription?.AttributeName;
  if ((status === 'ENABLED' || status === 'ENABLING') && attr === 'ttl') {
    return true;
  }
  await client.send(
    new UpdateTimeToLiveCommand({
      TableName: tableName,
      TimeToLiveSpecification: {
        Enabled: true,
        AttributeName: 'ttl',
      },
    })
  );
  return true;
}

export interface BootstrapResult {
  tableName: string;
  created: boolean;
  ttlEnabled: boolean;
  gsiVerified: boolean;
}

/**
 * Idempotently creates or validates the single-table `FogMode` schema.
 * Never deletes or truncates an existing table; throws if existing schema mismatches.
 */
export async function ensureFogModeTable(
  client: DynamoDBClient,
  tableName = DEFAULT_TABLE_NAME
): Promise<BootstrapResult> {
  let created = false;

  try {
    const existing = await client.send(new DescribeTableCommand({ TableName: tableName }));
    validateTableShape({
      tableName,
      keySchema: existing.Table?.KeySchema,
      attrDefs: existing.Table?.AttributeDefinitions,
      gsis: existing.Table?.GlobalSecondaryIndexes,
    });
  } catch (err) {
    if (!isErrorNamed(err, 'ResourceNotFoundException')) {
      throw err;
    }

    try {
      await client.send(
        new CreateTableCommand({
          TableName: tableName,
          BillingMode: 'PAY_PER_REQUEST',
          AttributeDefinitions: [
            { AttributeName: 'PK', AttributeType: 'S' },
            { AttributeName: 'SK', AttributeType: 'S' },
            { AttributeName: 'gsi1pk', AttributeType: 'S' },
            { AttributeName: 'gsi1sk', AttributeType: 'S' },
          ],
          KeySchema: [
            { AttributeName: 'PK', KeyType: 'HASH' },
            { AttributeName: 'SK', KeyType: 'RANGE' },
          ],
          GlobalSecondaryIndexes: [
            {
              IndexName: 'GSI1',
              KeySchema: [
                { AttributeName: 'gsi1pk', KeyType: 'HASH' },
                { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
              ],
              Projection: { ProjectionType: 'ALL' },
            },
          ],
        })
      );
      created = true;
    } catch (createErr) {
      if (!isErrorNamed(createErr, 'ResourceInUseException')) {
        throw createErr;
      }
      // Concurrent bootstrap created it; re-describe and validate below
    }

    await waitForActive(client, tableName);
    const verified = await client.send(new DescribeTableCommand({ TableName: tableName }));
    validateTableShape({
      tableName,
      keySchema: verified.Table?.KeySchema,
      attrDefs: verified.Table?.AttributeDefinitions,
      gsis: verified.Table?.GlobalSecondaryIndexes,
    });
  }

  const ttlEnabled = await ensureTtlEnabled(client, tableName);
  return {
    tableName,
    created,
    ttlEnabled,
    gsiVerified: true,
  };
}
