/**
 * HMAC-SHA256 Signed Expiring Tokens & Webhook Authentication
 * 1:1 compatible with the crypto signing code inside n8n WF01 and WF03.
 */
import crypto from 'node:crypto';

function getSigningSecret() {
  return process.env.TOKEN_SIGNING_SECRET || 'dev-signing-secret';
}

function getWebhookSecret() {
  return process.env.WEBHOOK_SHARED_SECRET || '';
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyWebhookSecret(req) {
  const expected = getWebhookSecret();
  if (!expected) return true;
  const provided = req.get('x-awtomate-secret') || req.get('x-webhook-secret') || '';
  return timingSafeEqualStr(provided, expected);
}

/**
 * Generates an expiring signed upload token for /upload?token=...
 */
export function signUploadToken({ ticket_id, call_id }, ttlMinutes) {
  const ttl = Number(ttlMinutes ?? process.env.UPLOAD_TOKEN_TTL_MIN ?? 45);
  const exp = Math.floor(Date.now() / 1000) + ttl * 60;
  const payload = Buffer.from(
    JSON.stringify({ scope: 'upload', ticket_id, call_id, exp })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', getSigningSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyUploadToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) {
    return { valid: false, error: 'Malformed upload token' };
  }
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig) return { valid: false, error: 'Invalid upload token format' };

  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(payloadB64)
    .digest('base64url');

  if (!timingSafeEqualStr(sig, expectedSig)) {
    return { valid: false, error: 'Invalid upload token signature' };
  }

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (decoded.scope !== 'upload' || !decoded.ticket_id || !decoded.call_id) {
      return { valid: false, error: 'Invalid upload token payload' };
    }
    if (!decoded.exp || Math.floor(Date.now() / 1000) > Number(decoded.exp)) {
      return { valid: false, error: 'Upload token expired' };
    }
    return { valid: true, ...decoded };
  } catch {
    return { valid: false, error: 'Corrupt upload token payload' };
  }
}

/**
 * Generates expiring HMAC query params for 1-click technician claim (/api/ack).
 */
export function signAckParams({ ticket_id, tech_id }, ttlMinutes) {
  const ttl = Number(ttlMinutes ?? process.env.ACK_TOKEN_TTL_MIN ?? 30);
  const exp = Math.floor(Date.now() / 1000) + ttl * 60;
  const base = `${ticket_id}:${tech_id}:${exp}`;
  const sig = crypto.createHmac('sha256', getSigningSecret()).update(base).digest('base64url');
  return { exp: String(exp), sig };
}

export function verifyAckParams({ ticket_id, tech_id, exp, sig }) {
  if (!ticket_id || !tech_id || !exp || !sig) {
    return { valid: false, error: 'Missing required ack signature parameters' };
  }
  if (Math.floor(Date.now() / 1000) > Number(exp)) {
    return { valid: false, error: 'Accept link has expired' };
  }
  const base = `${ticket_id}:${tech_id}:${exp}`;
  const expectedSig = crypto.createHmac('sha256', getSigningSecret()).update(base).digest('base64url');
  if (!timingSafeEqualStr(sig, expectedSig)) {
    return { valid: false, error: 'Invalid accept link signature' };
  }
  return { valid: true };
}
