import { describe, expect, it } from 'vitest';
import { validateDiscordDelivery } from './discord-notifications.js';

const request = {
  id: 'approval-1', status: 'approved', requester: 'owner', actionType: 'external_communication',
  expiresAt: new Date('2026-12-02T12:10:00.000Z'), batchId: 'batch-1',
  targetResource: 'discord:12345678901234567:22345678901234567',
  actionPayload: { guildId: '12345678901234567', channelId: '22345678901234567', messages: [{ notificationId: 'message-1', taskId: 'task-1', body: 'Approved body' }] },
  message: { notificationId: 'message-1', taskId: 'task-1', body: 'Approved body' },
};
const delivery = {
  connector: 'discord', operation: 'external_communication', status: 'pending',
  approvalRequestId: 'approval-1', grantConsumed: true, grantBatchMessageId: 'message-1',
  payload: { actionPayload: request.actionPayload, batchMessageId: 'message-1', message: request.message },
};
const notification = {
  id: 'message-1', approvalRequestId: 'approval-1', approvalBatchId: 'batch-1',
  approvalExpiresAt: request.expiresAt, taskId: 'task-1', body: 'Approved body', deliveryStatus: 'pending',
};
const destination = { guildId: '12345678901234567', channelId: '22345678901234567' };
const now = new Date('2026-12-02T12:00:00.000Z');

describe('Discord grant-bound delivery validation', () => {
  it('accepts only the exact owner-approved, unexpired message and destination', () => {
    expect(validateDiscordDelivery({ delivery, request, notification, destination, now })).toEqual({ ok: true });
  });

  it('rejects unapproved requests and unconsumed grants', () => {
    expect(validateDiscordDelivery({ delivery, request: { ...request, status: 'pending' }, notification, destination, now }))
      .toEqual({ ok: false, code: 'invalid_approval' });
    expect(validateDiscordDelivery({ delivery: { ...delivery, grantConsumed: false }, request, notification, destination, now }))
      .toEqual({ ok: false, code: 'invalid_grant' });
    expect(validateDiscordDelivery({ delivery: { ...delivery, grantBatchMessageId: 'another-message' }, request, notification, destination, now }))
      .toEqual({ ok: false, code: 'invalid_grant' });
  });

  it('rejects expired batches and changed messages or destinations', () => {
    expect(validateDiscordDelivery({ delivery, request, notification, destination, now: request.expiresAt }))
      .toEqual({ ok: false, code: 'approval_expired' });
    expect(validateDiscordDelivery({ delivery, request, notification: { ...notification, body: 'Changed body' }, destination, now }))
      .toEqual({ ok: false, code: 'message_changed' });
    expect(validateDiscordDelivery({ delivery, request, notification, destination: { ...destination, channelId: '32345678901234567' }, now }))
      .toEqual({ ok: false, code: 'destination_changed' });
    expect(validateDiscordDelivery({ delivery: { ...delivery, payload: { ...delivery.payload, actionPayload: { tampered: true } } }, request, notification, destination, now }))
      .toEqual({ ok: false, code: 'message_changed' });
  });
});
