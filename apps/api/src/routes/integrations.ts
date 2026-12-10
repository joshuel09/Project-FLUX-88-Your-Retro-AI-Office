import { desc, inArray } from 'drizzle-orm';
import { Hono } from 'hono';

import { getMockConnectorAdapter } from '@flux88/connectors';
import type { AppConfig } from '@flux88/config';
import type { Db } from '@flux88/db';
import { auditEvents, connectorAccounts } from '@flux88/db/schema';

const ACTIONS = [
  'outbox.github_comment_attempted', 'outbox.github_comment_sent', 'outbox.github_comment_failed', 'outbox.github_comment_uncertain', 'outbox.halted_revalidation',
  'discord.delivery_attempted', 'discord.delivery_sent', 'discord.delivery_failed', 'discord.delivery_uncertain', 'discord.delivery_halted',
] as const;

const SAFE_ERRORS: Record<string, { message: string; recovery: string }> = {
  authentication_failed: { message: 'The provider rejected the configured credentials.', recovery: 'Check the connector credentials, then retry.' },
  permission_denied: { message: 'The provider denied this delivery.', recovery: 'Review the connector permissions.' },
  rate_limited: { message: 'The provider is rate limiting requests.', recovery: 'Wait before retrying.' },
  delivery_uncertain: { message: 'The delivery outcome could not be confirmed.', recovery: 'Check the provider before retrying.' },
  worker_restarted_during_delivery: { message: 'The worker stopped during delivery, so the outcome could not be confirmed.', recovery: 'Check the provider before retrying.' },
  provider_unavailable: { message: 'The provider is temporarily unavailable.', recovery: 'Try again later.' },
  invalid_or_unavailable_target: { message: 'The delivery target is invalid or unavailable.', recovery: 'Review the approved target.' },
  provider_failure: { message: 'The provider could not complete delivery.', recovery: 'Review connector status and retry when ready.' },
  invalid_approval_before_network: { message: 'Delivery stopped because its approval is no longer valid.', recovery: 'Request a new approval.' },
  approval_expired_before_network: { message: 'Delivery stopped because its approval expired.', recovery: 'Request a new approval.' },
  github_connector_not_write_enabled: { message: 'GitHub delivery is unavailable in the current account mode.', recovery: 'Review connector mode and approval settings.' },
  github_comment_binding_changed: { message: 'GitHub delivery stopped because its approved details changed.', recovery: 'Review the request and create a new approval.' },
  invalid_approval: { message: 'Delivery stopped because its approval is no longer valid.', recovery: 'Request a new approval.' },
  invalid_grant: { message: 'Delivery stopped because its approval grant is invalid.', recovery: 'Request a new approval.' },
  approval_expired: { message: 'Delivery stopped because its approval expired.', recovery: 'Request a new approval.' },
  message_changed: { message: 'Delivery stopped because the approved message changed.', recovery: 'Review the message and request a new approval.' },
  destination_changed: { message: 'Delivery stopped because the destination changed.', recovery: 'Review the destination and request a new approval.' },
  outbox_binding_changed: { message: 'Delivery stopped because its approved details changed.', recovery: 'Review the request and create a new approval.' },
};

function eventOutcome(action: string, payload: unknown) {
  if (action.endsWith('_sent')) return { status: 'ok' as const, error: null };
  if (action.endsWith('_attempted')) return { status: 'pending' as const, error: null };
  const codeValue = payload && typeof payload === 'object' ? (payload as Record<string, unknown>).code : undefined;
  const code = typeof codeValue === 'string' && SAFE_ERRORS[codeValue] ? codeValue : 'provider_failure';
  return { status: 'error' as const, error: { code, ...SAFE_ERRORS[code]! } };
}

/** Mounted only under the authenticated-owner API. Never returns account config or raw audit payloads. */
export function integrationRoutes(db: Db, config: AppConfig) {
  const app = new Hono();
  app.get('/', async (c) => {
    const accounts = await db.select({ id: connectorAccounts.id, provider: connectorAccounts.provider,
      mode: connectorAccounts.mode, lastSyncAt: connectorAccounts.lastSyncAt }).from(connectorAccounts)
      .where(inArray(connectorAccounts.provider, ['github', 'discord', 'trello']));
    const events = await db.select({ action: auditEvents.action, targetType: auditEvents.targetType,
      createdAt: auditEvents.createdAt, payload: auditEvents.payload })
      .from(auditEvents).where(inArray(auditEvents.action, [...ACTIONS]))
      .orderBy(desc(auditEvents.createdAt)).limit(200);

    const items = accounts.map((account) => {
      const adapter = getMockConnectorAdapter(account.provider);
      const requestedLive = account.provider === 'github' ? config.GITHUB_CONNECTOR === 'live'
        : account.provider === 'discord' ? config.DISCORD_CONNECTOR === 'live' : config.TRELLO_CONNECTOR === 'live';
      const liveEnabled = account.provider === 'github' ? requestedLive && account.mode === 'write_enabled'
        : account.provider === 'discord' && requestedLive;
      const simulated = !requestedLive && Boolean(adapter);
      const adapterMode = liveEnabled ? 'live' : requestedLive ? 'unavailable' : adapter ? 'mock' : 'unavailable';
      const availability = liveEnabled ? 'live' : requestedLive ? 'unavailable' : adapter ? 'simulated' : 'unavailable';
      const relevantEvents = events.filter((event) => {
        if (account.provider === 'github') {
          if (event.targetType !== 'outbox') return false;
          if (event.action.startsWith('outbox.github_comment_')) return true;
          const code = event.payload && typeof event.payload === 'object'
            ? (event.payload as Record<string, unknown>).code : undefined;
          return event.action === 'outbox.halted_revalidation' && typeof code === 'string' &&
            (code.startsWith('github_') || code === 'invalid_approval_before_network' || code === 'approval_expired_before_network');
        }
        return account.provider === 'discord' && event.targetType === 'notification' && event.action.startsWith('discord.delivery_');
      });
      const latest = relevantEvents[0];
      const outcome = latest ? eventOutcome(latest.action, latest.payload) : null;
      const mockHealth = adapter?.health();
      const status = outcome?.status ?? (liveEnabled ? 'unknown' : requestedLive ? 'unavailable' : adapter ? 'mock' : 'unavailable');
      const message = outcome?.error?.message ?? (status === 'ok' ? 'Most recent delivery succeeded.'
        : status === 'pending' ? 'Delivery is in progress.'
          : status === 'error' ? 'Most recent delivery needs attention.'
            : requestedLive && account.provider === 'github' && !liveEnabled
              ? 'Live GitHub comment delivery is unavailable in read-only account mode; feedback polling is not wired.'
            : requestedLive && !liveEnabled ? 'Live adapter is not implemented for this connector.'
              : liveEnabled ? 'Live connector is enabled; no delivery result is recorded yet.'
                : mockHealth?.message ?? 'No connector is available.');
      return {
        id: account.id, provider: account.provider, mode: account.mode, adapterMode, availability, status,
        message, healthSimulated: simulated, mock: simulated, error: outcome?.error ?? null,
        recovery: outcome?.error?.recovery ?? null,
        capabilityNote: account.provider === 'github'
          ? 'GitHub feedback polling is not wired; live comments require write-enabled account mode.'
          : account.provider === 'trello' && requestedLive ? 'A live Trello adapter is not implemented.' : null,
        lastSyncAt: account.lastSyncAt?.toISOString() ?? null,
        lastDeliveryAt: latest?.createdAt.toISOString() ?? null,
        lastActivityAt: latest?.createdAt.toISOString() ?? account.lastSyncAt?.toISOString() ?? null,
      };
    });
    return c.json({ items });
  });
  return app;
}
