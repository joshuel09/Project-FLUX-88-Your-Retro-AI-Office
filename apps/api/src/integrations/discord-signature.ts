import { createPublicKey, verify } from 'node:crypto';

const freshnessWindowMs = 5 * 60_000;
const ed25519SpkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');

export function verifyDiscordSignature(input: {
  signature?: string;
  timestamp?: string;
  rawBody: Uint8Array;
  publicKey: string;
  now?: number;
}): boolean {
  const { signature, timestamp, rawBody, publicKey, now = Date.now() } = input;
  if (!signature || !timestamp || !/^\d{1,16}$/.test(timestamp) || !/^[0-9a-f]{128}$/i.test(signature) ||
      !/^[0-9a-f]{64}$/i.test(publicKey)) return false;

  const timestampSeconds = Number(timestamp);
  const timestampMs = timestampSeconds * 1000;
  if (!Number.isSafeInteger(timestampSeconds) || !Number.isSafeInteger(timestampMs) ||
      !Number.isFinite(now) || Math.abs(now - timestampMs) > freshnessWindowMs) return false;

  try {
    const key = createPublicKey({
      key: Buffer.concat([ed25519SpkiPrefix, Buffer.from(publicKey, 'hex')]),
      format: 'der',
      type: 'spki',
    });
    return verify(null, Buffer.concat([Buffer.from(timestamp, 'utf8'), Buffer.from(rawBody)]), key, Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}
