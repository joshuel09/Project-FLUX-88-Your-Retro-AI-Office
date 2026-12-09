import { describe, expect, it } from 'vitest';

import { loadConfig } from './index.js';

describe('LLM provider configuration', () => {
  it('keeps mock mode as the no-credential default', () => {
    expect(loadConfig({}).MOCK_LLM).toBe(true);
  });

  it('requires a key, model, and explicit token rates for live mode without echoing values', () => {
    expect(() => loadConfig({ MOCK_LLM: 'false' })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => loadConfig({ MOCK_LLM: 'false', ANTHROPIC_API_KEY: '   ' })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => loadConfig({
      MOCK_LLM: 'false',
      ANTHROPIC_API_KEY: 'test-only-key',
      ANTHROPIC_MODEL: 'claude-test',
    })).toThrow(/ANTHROPIC_INPUT_COST_CENTS_PER_MILLION/);
    expect(() => loadConfig({
      MOCK_LLM: 'false',
      ANTHROPIC_API_KEY: 'test-only-key',
      ANTHROPIC_MODEL: 'claude-test',
      ANTHROPIC_INPUT_COST_CENTS_PER_MILLION: '-1',
      ANTHROPIC_OUTPUT_COST_CENTS_PER_MILLION: '1500',
    })).toThrow(/ANTHROPIC_INPUT_COST_CENTS_PER_MILLION/);
    expect(() => loadConfig({
      MOCK_LLM: 'false',
      ANTHROPIC_API_KEY: 'test-only-key',
      ANTHROPIC_MODEL: 'claude-test',
      ANTHROPIC_INPUT_COST_CENTS_PER_MILLION: '',
      ANTHROPIC_OUTPUT_COST_CENTS_PER_MILLION: '1500',
    })).toThrow(/ANTHROPIC_INPUT_COST_CENTS_PER_MILLION/);
  });

  it('parses live model and cost rates', () => {
    const config = loadConfig({
      MOCK_LLM: 'false',
      ANTHROPIC_API_KEY: 'test-only-key',
      ANTHROPIC_MODEL: 'claude-test',
      ANTHROPIC_INPUT_COST_CENTS_PER_MILLION: '300',
      ANTHROPIC_OUTPUT_COST_CENTS_PER_MILLION: '1500',
    });

    expect(config).toMatchObject({
      MOCK_LLM: false,
      ANTHROPIC_MODEL: 'claude-test',
      ANTHROPIC_INPUT_COST_CENTS_PER_MILLION: 300,
      ANTHROPIC_OUTPUT_COST_CENTS_PER_MILLION: 1500,
    });
  });
});

describe('GitHub and Discord configuration', () => {
  it('uses a bounded reminder interval with a 24-hour default', () => {
    expect(loadConfig({}).DISCORD_REMINDER_INTERVAL_HOURS).toBe(24);
    expect(loadConfig({ DISCORD_REMINDER_INTERVAL_HOURS: '168' }).DISCORD_REMINDER_INTERVAL_HOURS).toBe(168);
    expect(() => loadConfig({ DISCORD_REMINDER_INTERVAL_HOURS: '0' })).toThrow(/DISCORD_REMINDER_INTERVAL_HOURS/);
    expect(() => loadConfig({ DISCORD_REMINDER_INTERVAL_HOURS: '169' })).toThrow(/DISCORD_REMINDER_INTERVAL_HOURS/);
  });

  it('rejects quiet-hour values outside the 24-hour clock', () => {
    expect(() => loadConfig({ QUIET_HOURS: '24:00-07:00' })).toThrow(/QUIET_HOURS/);
    expect(() => loadConfig({ QUIET_HOURS: '22:60-07:00' })).toThrow(/QUIET_HOURS/);
  });

  it('keeps mock connectors enabled with empty allowlists and no credentials by default', () => {
    expect(loadConfig({})).toMatchObject({
      GITHUB_CONNECTOR: 'mock',
      DISCORD_CONNECTOR: 'mock',
      GITHUB_REPOSITORIES: [],
      DISCORD_NOTIFICATION_TEMPLATES: [],
    });
  });

  it('parses repository, destination, and notification allowlists', () => {
    expect(loadConfig({
      GITHUB_TOKEN: 'test-github-token',
      GITHUB_REPOSITORIES: 'owner/repo, second/project',
      DISCORD_BOT_TOKEN: 'test-discord-token',
      DISCORD_OWNER_USER_ID: '12345678901234567',
      DISCORD_GUILD_ID: '22345678901234567',
      DISCORD_CHANNEL_ID: '32345678901234567',
      DISCORD_NOTIFICATION_TEMPLATES: 'task_update, review_reminder, approved_message',
    })).toMatchObject({
      GITHUB_REPOSITORIES: ['owner/repo', 'second/project'],
      DISCORD_OWNER_USER_ID: '12345678901234567',
      DISCORD_GUILD_ID: '22345678901234567',
      DISCORD_CHANNEL_ID: '32345678901234567',
      DISCORD_NOTIFICATION_TEMPLATES: ['task_update', 'review_reminder', 'approved_message'],
    });
  });

  it('accepts only a 32-byte Discord application public key', () => {
    expect(loadConfig({ DISCORD_APPLICATION_PUBLIC_KEY: 'a'.repeat(64) }).DISCORD_APPLICATION_PUBLIC_KEY)
      .toBe('a'.repeat(64));
    expect(() => loadConfig({ DISCORD_APPLICATION_PUBLIC_KEY: 'bad-key' }))
      .toThrow(/DISCORD_APPLICATION_PUBLIC_KEY/);
  });

  it('reports invalid connector fields without echoing credentials', () => {
    const githubSecret = 'github-secret-must-not-appear';
    const discordSecret = 'discord-secret-must-not-appear';

    let githubError = '';
    try {
      loadConfig({ GITHUB_CONNECTOR: 'live', GITHUB_TOKEN: githubSecret, GITHUB_REPOSITORIES: 'not-a-repository' });
    } catch (error) {
      githubError = error instanceof Error ? error.message : String(error);
    }
    let discordError = '';
    try {
      loadConfig({
        DISCORD_CONNECTOR: 'live',
        DISCORD_BOT_TOKEN: discordSecret,
        DISCORD_OWNER_USER_ID: 'owner',
        DISCORD_GUILD_ID: 'guild',
        DISCORD_CHANNEL_ID: 'channel',
        DISCORD_NOTIFICATION_TEMPLATES: 'free_form',
      });
    } catch (error) {
      discordError = error instanceof Error ? error.message : String(error);
    }

    expect(githubError).toContain('GITHUB_REPOSITORIES');
    expect(githubError).not.toContain(githubSecret);
    expect(discordError).toContain('DISCORD_OWNER_USER_ID');
    expect(discordError).toContain('DISCORD_NOTIFICATION_TEMPLATES');
    expect(discordError).not.toContain(discordSecret);
  });

  it('enables live GitHub only with a token and repository allowlist', () => {
    expect(loadConfig({
      GITHUB_CONNECTOR: 'live',
      GITHUB_TOKEN: 'test-github-token',
      GITHUB_REPOSITORIES: 'owner/repo',
    })).toMatchObject({ GITHUB_CONNECTOR: 'live', GITHUB_REPOSITORIES: ['owner/repo'] });
    expect(() => loadConfig({
      DISCORD_CONNECTOR: 'live',
      DISCORD_BOT_TOKEN: 'test-discord-token',
      DISCORD_OWNER_USER_ID: '12345678901234567',
      DISCORD_GUILD_ID: '22345678901234567',
      DISCORD_CHANNEL_ID: '32345678901234567',
      DISCORD_NOTIFICATION_TEMPLATES: 'task_update',
    })).toThrow(/DISCORD_NOTIFICATION_TEMPLATES/);
  });

  it('allows live Discord only with credentials, a fixed destination, and approved messages enabled', () => {
    expect(loadConfig({
      DISCORD_CONNECTOR: 'live', DISCORD_BOT_TOKEN: 'test-discord-token',
      DISCORD_OWNER_USER_ID: '12345678901234567', DISCORD_GUILD_ID: '22345678901234567',
      DISCORD_CHANNEL_ID: '32345678901234567', DISCORD_NOTIFICATION_TEMPLATES: 'approved_message',
    }).DISCORD_CONNECTOR).toBe('live');
  });
});
