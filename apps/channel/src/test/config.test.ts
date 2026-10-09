import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadChannelConfig } from '../config.js';

const base: Record<string, string> = {
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_APP_TOKEN: 'xapp-test',
  ACCORD_SLACK_TEAM_ID: 'T0ACCORD',
  ACCORD_SLACK_CHANNEL_ID: 'C0ACCORD',
  ACCORD_OWNER_SLACK_USER_ID: 'U0OWNER',
  DATABASE_URL: 'postgres://localhost/accord',
  GOOGLE_API_KEY: 'google-test',
  GITHUB_TOKEN: 'ghp-test',
  ACCORD_GITHUB_OWNER: 'owner',
  ACCORD_GITHUB_REPO: 'repo',
  ACCORD_REPO_REF: 'main',
};

describe('loadChannelConfig transport', () => {
  it('defaults to the managed transport and requires the Intelligence credentials', () => {
    assert.throws(() => loadChannelConfig(base), /INTELLIGENCE_API_KEY, CHANNEL_CODE/);
    const config = loadChannelConfig({ ...base, INTELLIGENCE_API_KEY: 'cpk-test', CHANNEL_CODE: 'accord' });
    assert.equal(config.transport, 'managed');
    assert.equal(config.channelCode, 'accord');
    assert.ok(config.knownSecretValues.includes('cpk-test'));
  });

  it('runs direct without any CopilotKit Intelligence configuration', () => {
    const config = loadChannelConfig({ ...base, ACCORD_SLACK_TRANSPORT: 'direct' });
    assert.equal(config.transport, 'direct');
    assert.equal(config.intelligenceApiKey, '');
    assert.equal(config.channelCode, '');
    assert.equal(config.slackAppToken, 'xapp-test');
  });

  it('still requires the Slack Socket Mode app token and other bridge settings in direct mode', () => {
    const { SLACK_APP_TOKEN: _omitted, ...withoutAppToken } = base;
    assert.throws(() => loadChannelConfig({ ...withoutAppToken, ACCORD_SLACK_TRANSPORT: 'direct' }), /SLACK_APP_TOKEN/);
  });

  it('keeps optional Intelligence values in direct mode so they are still redacted', () => {
    const config = loadChannelConfig({ ...base, ACCORD_SLACK_TRANSPORT: 'direct', INTELLIGENCE_API_KEY: 'cpk-test', CHANNEL_CODE: 'accord' });
    assert.equal(config.channelCode, 'accord');
    assert.ok(config.knownSecretValues.includes('cpk-test'));
  });

  it('treats a blank transport as managed and rejects an unknown one', () => {
    assert.equal(loadChannelConfig({ ...base, ACCORD_SLACK_TRANSPORT: '  ', INTELLIGENCE_API_KEY: 'k', CHANNEL_CODE: 'c' }).transport, 'managed');
    assert.throws(() => loadChannelConfig({ ...base, ACCORD_SLACK_TRANSPORT: 'bolt' }), /ACCORD_SLACK_TRANSPORT must be managed or direct/);
  });
});
