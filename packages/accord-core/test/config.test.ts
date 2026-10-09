import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadAccordConfig } from '../src/config.js';

const base: NodeJS.ProcessEnv = {
  ACCORD_MODE: 'demo',
  PORT: '3000',
  ACCORD_MODEL_PROVIDER: 'google',
  GOOGLE_API_KEY: 'google-test',
  ACCORD_MODEL: 'gemini-3.1-flash-lite',
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_APP_TOKEN: 'xapp-test',
  ACCORD_SLACK_TEAM_ID: 'T0ACCORD',
  ACCORD_SLACK_CHANNEL_ID: 'C0ACCORD',
  ACCORD_OWNER_SLACK_USER_ID: 'U0OWNER',
  GITHUB_TOKEN: 'ghp-test',
  ACCORD_GITHUB_OWNER: 'owner',
  ACCORD_GITHUB_REPO: 'repo',
  ACCORD_REPO_REF: 'main',
  ACCORD_REPO_PATH_PREFIX: 'fixtures/retention-app/',
  DATABASE_URL: 'postgres://localhost/accord',
  CLICKHOUSE_URL: 'http://localhost:8123',
  CLICKHOUSE_USER: 'reader',
  CLICKHOUSE_PASSWORD: 'secret',
  CLICKHOUSE_DATABASE: 'accord',
  TRIGGER_SECRET_KEY: 'tr_dev_test',
  TRIGGER_PROJECT_REF: 'proj_test',
  ACCORD_DATASET_VERSION: 'v1',
};

describe('loadAccordConfig Slack transport', () => {
  it('requires the CopilotKit Intelligence settings for the default managed transport', () => {
    assert.throws(() => loadAccordConfig(base), /INTELLIGENCE_API_KEY is required/);
    assert.throws(() => loadAccordConfig({ ...base, INTELLIGENCE_API_KEY: 'cpk' }), /CHANNEL_CODE is required/);
    const config = loadAccordConfig({ ...base, INTELLIGENCE_API_KEY: 'cpk', CHANNEL_CODE: 'accord' });
    assert.deepEqual(config.intelligence, { apiKey: 'cpk', channelCode: 'accord' });
  });

  it('does not require them for the direct transport', () => {
    const config = loadAccordConfig({ ...base, ACCORD_SLACK_TRANSPORT: 'direct' });
    assert.deepEqual(config.intelligence, { apiKey: '', channelCode: '' });
  });

  it('keeps them when configured for the direct transport', () => {
    const config = loadAccordConfig({ ...base, ACCORD_SLACK_TRANSPORT: 'direct', INTELLIGENCE_API_KEY: 'cpk', CHANNEL_CODE: 'accord' });
    assert.deepEqual(config.intelligence, { apiKey: 'cpk', channelCode: 'accord' });
  });

  it('rejects an unknown transport instead of guessing', () => {
    assert.throws(() => loadAccordConfig({ ...base, ACCORD_SLACK_TRANSPORT: 'bolt' }), /ACCORD_SLACK_TRANSPORT must be managed or direct/);
  });
});
