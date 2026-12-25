// Web Push with node:crypto only: VAPID (RFC 8292) says who is sending, and aes128gcm
// (RFC 8291 and RFC 8188) encrypts the message so that only the browser can read it.
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  ECDH,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto';

// The server posts to an address a client gave it, so only real push services are allowed.
// Otherwise a fan could make it call machines on our own network. An entry that starts
// with a dot allows the subdomains of that name.
export const PUSH_HOSTS = [
  'fcm.googleapis.com',
  '.push.services.mozilla.com',
  '.notify.windows.com',
  '.push.apple.com',
];
const MAX_ENDPOINT_LENGTH = 2048;

const CURVE = 'prime256v1';
// A push service need not accept more than 4096 bytes. The header, the delimiter and the
// tag take 103 of them.
const MAX_PLAINTEXT = 3993;
const RECORD_SIZE = 4096;
// RFC 8292 allows at most 24 hours.
const TOKEN_SECONDS = 12 * 60 * 60;

// The entry of the list that this endpoint belongs to. Some services give each region its
// own hostname, so the hostname alone does not say which service it is.
export function pushServiceOf(endpoint, hosts = PUSH_HOSTS) {
  const hostname = URL.parse(endpoint)?.hostname ?? '';
  return hosts.find((host) => (host.startsWith('.') ? hostname.endsWith(host) : hostname === host));
}

export function endpointAllowed(endpoint, hosts = PUSH_HOSTS) {
  if (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT_LENGTH) return false;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return (
    // Anything the parser would rewrite is refused, so what we check is what we call.
    url.href === endpoint &&
    url.protocol === 'https:' &&
    // The service ignores a fragment, so one browser could be stored many times over.
    !endpoint.includes('#') &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    pushServiceOf(endpoint, hosts) !== undefined
  );
}

// The bytes of an unpadded base64url value of exactly this length, or null. Node's decoder
// skips what it does not understand, so the result is encoded again and compared.
function decodeKey(value, length) {
  if (typeof value !== 'string') return null;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === length && bytes.toString('base64url') === value ? bytes : null;
}

// An uncompressed point that is on P-256. A point off the curve could be used to learn
// about our private key, so RFC 8291 requires this check.
export function isPublicKey(value) {
  const point = decodeKey(value, 65);
  if (!point || point[0] !== 4) return false;
  try {
    ECDH.convertKey(point, CURVE);
    return true;
  } catch {
    return false;
  }
}

export const isAuthSecret = (value) => decodeKey(value, 16) !== null;

export function generateVapidKeys() {
  const pair = createECDH(CURVE);
  const publicKey = pair.generateKeys('base64url');
  // getPrivateKey drops leading zero bytes, and a key must always be 32 bytes.
  const scalar = pair.getPrivateKey();
  const privateKey = Buffer.concat([Buffer.alloc(32 - scalar.length), scalar]);
  return { publicKey, privateKey: privateKey.toString('base64url') };
}

export function keysMatch(publicKey, privateKey) {
  const scalar = decodeKey(privateKey, 32);
  if (!scalar || !isPublicKey(publicKey)) return false;
  try {
    const pair = createECDH(CURVE);
    pair.setPrivateKey(scalar);
    return pair.getPublicKey('base64url') === publicKey;
  } catch {
    return false;
  }
}

const encodeJson = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

// The Authorization header: a token signed with our key, and the public key to check it.
// The audience ties the token to one push service, so another cannot replay it elsewhere.
export function vapidHeader(endpoint, { publicKey, privateKey, subject }, now = Date.now()) {
  const point = Buffer.from(publicKey, 'base64url');
  const key = createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
      d: privateKey,
    },
  });
  const claims = {
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + TOKEN_SECONDS,
    sub: subject,
  };
  const unsigned = `${encodeJson({ typ: 'JWT', alg: 'ES256' })}.${encodeJson(claims)}`;
  // A JWT wants the two numbers of the signature side by side, not Node's default DER.
  const signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${signature.toString('base64url')}, k=${publicKey}`;
}

const derive = (secret, salt, info, length) =>
  Buffer.from(hkdfSync('sha256', secret, salt, info, length));

// The body of a push request. `fixed` lets the RFC example be reproduced; a real message
// must use a new salt and a new sender key every time, so never pass it outside tests.
export function encryptPayload(plaintext, { p256dh, auth }, fixed = {}) {
  const message = Buffer.from(plaintext);
  if (message.length > MAX_PLAINTEXT) throw new RangeError('Push payload is too long');

  // A one-off key pair, combined with the browser's public key into a shared secret.
  const sender = createECDH(CURVE);
  if (fixed.privateKey) sender.setPrivateKey(fixed.privateKey, 'base64url');
  else sender.generateKeys();
  const senderPublic = sender.getPublicKey();
  const receiverPublic = Buffer.from(p256dh, 'base64url');
  const shared = sender.computeSecret(receiverPublic);

  // RFC 8291: mix in the browser's secret and both public keys.
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), receiverPublic, senderPublic]);
  const inputKey = derive(shared, Buffer.from(auth, 'base64url'), info, 32);

  // RFC 8188: the salt then gives the content key and the nonce.
  const salt = fixed.salt ? Buffer.from(fixed.salt, 'base64url') : randomBytes(16);
  const key = derive(inputKey, salt, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = derive(inputKey, salt, 'Content-Encoding: nonce\0', 12);

  // One record only. The byte 2 after the text marks it as the last one.
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  const encrypted = Buffer.concat([
    cipher.update(Buffer.concat([message, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  // Header: salt, record size, and the sender's public key as the key id.
  const header = Buffer.alloc(21);
  salt.copy(header);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(senderPublic.length, 20);
  return Buffer.concat([header, senderPublic, encrypted]);
}

// Posts one message to a push service and returns its status. Throws on network errors,
// redirects and timeouts.
export async function sendPush({
  subscription,
  payload,
  authorization,
  ttlSeconds,
  topic,
  signal,
  fetch = globalThis.fetch,
}) {
  const response = await fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      // How long the service keeps it for a browser that is offline.
      TTL: String(ttlSeconds),
      Urgency: 'high',
      // A newer message with the same topic replaces one that is still waiting.
      Topic: topic,
    },
    body: encryptPayload(payload, subscription),
    // A redirect could lead anywhere, past the check of the host.
    redirect: 'error',
    signal,
  });
  // Nothing in the answer is needed, and it must not hold the connection.
  await response.body?.cancel().catch(() => {});
  return response.status;
}
