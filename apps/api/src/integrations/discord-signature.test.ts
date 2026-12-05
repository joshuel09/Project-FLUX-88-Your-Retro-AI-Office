import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyDiscordSignature } from './discord-signature.js';

const now = Date.parse('2026-12-05T03:00:00.000Z');
const timestamp = String(now / 1000);
const body = Buffer.from('{"type":2,"id":"interaction-1"}');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const discordPublicKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');

function signedHeaders(rawBody = body, sentAt = timestamp) {
  const signature = sign(null, Buffer.concat([Buffer.from(sentAt), rawBody]), privateKey).toString('hex');
  return { signature, timestamp: sentAt };
}

describe('verifyDiscordSignature', () => {
  it('accepts a valid signature over timestamp and exact raw body', () => {
    const headers = signedHeaders();
    expect(verifyDiscordSignature({ ...headers, rawBody: body, publicKey: discordPublicKey, now })).toBe(true);
  });

  it('rejects a changed body', () => {
    const headers = signedHeaders();
    expect(verifyDiscordSignature({ ...headers, rawBody: Buffer.from(`${body.toString()} `), publicKey: discordPublicKey, now })).toBe(false);
  });

  it('rejects missing or malformed headers and keys', () => {
    const headers = signedHeaders();
    expect(verifyDiscordSignature({ timestamp, rawBody: body, publicKey: discordPublicKey, now })).toBe(false);
    expect(verifyDiscordSignature({ signature: headers.signature, rawBody: body, publicKey: discordPublicKey, now })).toBe(false);
    expect(verifyDiscordSignature({ ...headers, rawBody: body, publicKey: 'not-a-key', now })).toBe(false);
    expect(verifyDiscordSignature({ ...headers, signature: 'zz', rawBody: body, publicKey: discordPublicKey, now })).toBe(false);
    expect(verifyDiscordSignature({ ...headers, timestamp: 'not-a-timestamp', rawBody: body, publicKey: discordPublicKey, now })).toBe(false);
  });

  it('rejects timestamps outside the five-minute window', () => {
    for (const sentAt of [String(now / 1000 - 301), String(now / 1000 + 301)]) {
      const headers = signedHeaders(body, sentAt);
      expect(verifyDiscordSignature({ ...headers, rawBody: body, publicKey: discordPublicKey, now })).toBe(false);
    }
    const boundaryTimestamp = String(now / 1000 - 300);
    const boundaryHeaders = signedHeaders(body, boundaryTimestamp);
    expect(verifyDiscordSignature({ ...boundaryHeaders, rawBody: body, publicKey: discordPublicKey, now })).toBe(true);
  });

  it('leaves fresh duplicate replay rejection to durable interaction-ID deduplication', () => {
    const headers = signedHeaders();
    const input = { ...headers, rawBody: body, publicKey: discordPublicKey, now };
    expect(verifyDiscordSignature(input)).toBe(true);
    expect(verifyDiscordSignature(input)).toBe(true);
  });
});
