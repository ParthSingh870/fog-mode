import { afterEach, describe, expect, it } from 'vitest';
import {
  resolveDynamoRuntimeConfig,
  resolveSafeLocalDynamoEndpoint,
} from './dynamoClient';

describe('dynamoClient configuration safety (Fix F)', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('rejects missing or unauthorized external endpoints in local mode', () => {
    delete process.env.DYNAMODB_ENDPOINT;
    expect(() => resolveSafeLocalDynamoEndpoint()).toThrow(/DYNAMODB_ENDPOINT is required/);
    expect(() => resolveSafeLocalDynamoEndpoint('https://dynamodb.us-east-1.amazonaws.com')).toThrow(
      /Refusing non-local DynamoDB endpoint/
    );
  });

  it('preserves consistent deterministic local credential namespace across SAM/host', () => {
    process.env.FOGMODE_PROFILE = 'aws-local';
    process.env.DYNAMODB_ENDPOINT = 'http://127.0.0.1:8000';
    process.env.AWS_ACCESS_KEY_ID = 'sam-injected-random-key';
    process.env.AWS_SECRET_ACCESS_KEY = 'sam-injected-random-secret';
    delete process.env.DYNAMODB_LOCAL_ACCESS_KEY_ID;
    delete process.env.DYNAMODB_LOCAL_SECRET_ACCESS_KEY;

    const cfg = resolveDynamoRuntimeConfig();
    expect(cfg.mode).toBe('local');
    expect(cfg.endpoint).toBe('http://127.0.0.1:8000');
    expect(cfg.credentials).toEqual({
      accessKeyId: 'local',
      secretAccessKey: 'local',
    });
  });

  it('supports mocked production AWS SDK default endpoint & IAM role only when ALLOW_AWS_CLOUD=true', () => {
    process.env.FOGMODE_PROFILE = 'prod';
    process.env.DYNAMODB_ENDPOINT = '';
    delete process.env.DYNAMODB_LOCAL_ACCESS_KEY_ID;
    delete process.env.DYNAMODB_LOCAL_SECRET_ACCESS_KEY;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;

    process.env.ALLOW_AWS_CLOUD = 'false';
    expect(() => resolveDynamoRuntimeConfig()).toThrow(/ALLOW_AWS_CLOUD=true/);

    process.env.ALLOW_AWS_CLOUD = 'true';
    const prodCfg = resolveDynamoRuntimeConfig({ region: 'ap-south-1' });
    expect(prodCfg).toEqual({
      mode: 'aws-prod',
      region: 'ap-south-1',
      endpoint: undefined,
      credentials: undefined,
    });
  });

  it('rejects local dummy credentials or local endpoints in production mode', () => {
    process.env.FOGMODE_PROFILE = 'prod';
    process.env.ALLOW_AWS_CLOUD = 'true';
    process.env.AWS_ACCESS_KEY_ID = 'local';
    expect(() => resolveDynamoRuntimeConfig()).toThrow(/Refusing local dummy DynamoDB credentials/);

    delete process.env.AWS_ACCESS_KEY_ID;
    process.env.DYNAMODB_ENDPOINT = 'http://127.0.0.1:8000';
    expect(() => resolveDynamoRuntimeConfig()).toThrow(/Refusing unsafe or local DYNAMODB_ENDPOINT/);
  });
});
