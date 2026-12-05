import crypto from 'node:crypto';

export function base64UrlEncode(input: Uint8Array | ArrayBuffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input as ArrayBuffer);
  return buf
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

export function base64UrlDecode(str: string): Uint8Array {
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4 !== 0) {
    base64 += '=';
  }
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

export function generateSecret(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export async function hashString(str: string): Promise<string> {
  const msgBuffer = new TextEncoder().encode(str);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function signToken(payload: object, secret: string): Promise<string> {
  const header = { alg: 'HS256', typ: 'JWT' };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const data = `${encodedHeader}.${encodedPayload}`;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  const encodedSig = base64UrlEncode(signature);
  return `${data}.${encodedSig}`;
}

export async function verifyToken(
  token: string,
  secret: string,
  expectedAud?: string
): Promise<Record<string, unknown> | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [encodedHeader, encodedPayload, encodedSig] = parts;
    if (!encodedHeader || !encodedPayload || !encodedSig) return null;
    const data = `${encodedHeader}.${encodedPayload}`;

    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );

    const sigBytes = base64UrlDecode(encodedSig);
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      enc.encode(data)
    );

    if (!valid) return null;

    const payloadJson = Buffer.from(base64UrlDecode(encodedPayload)).toString('utf8');
    const payload = JSON.parse(payloadJson);

    // Check expiration
    if (payload.exp && typeof payload.exp === 'number') {
      if (Date.now() >= payload.exp * 1000) {
        return null;
      }
    }

    // Check audience if expected
    if (expectedAud) {
      if (typeof payload['aud'] !== 'string' || payload['aud'] !== expectedAud) {
        return null;
      }
    }

    return payload;
  } catch {
    return null;
  }
}

export async function hashPassphrase(passphrase: string, saltStr?: string, iterations = 10000): Promise<string> {
  const salt = saltStr ? Buffer.from(saltStr, 'hex') : crypto.randomBytes(16);
  const derivedKey = await new Promise<Buffer>((resolve, reject) => {
    crypto.pbkdf2(passphrase, salt, iterations, 32, 'sha256', (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
  return `${salt.toString('hex')}:${iterations}:${derivedKey.toString('hex')}`;
}

export async function verifyPassphrase(passphrase: string, storedHash: string): Promise<boolean> {
  try {
    const parts = storedHash.split(':');
    let saltHex: string, iterations: number, keyHex: string;
    if (parts.length === 3) {
      saltHex = parts[0]!;
      iterations = parseInt(parts[1]!, 10);
      keyHex = parts[2]!;
    } else if (parts.length === 2) {
      saltHex = parts[0]!;
      iterations = 100000; // legacy default
      keyHex = parts[1]!;
    } else {
      return false;
    }
    if (!saltHex || !keyHex || isNaN(iterations)) return false;
    const salt = Buffer.from(saltHex, 'hex');
    const expectedKey = Buffer.from(keyHex, 'hex');

    const derivedKey = await new Promise<Buffer>((resolve, reject) => {
      crypto.pbkdf2(passphrase, salt, iterations, 32, 'sha256', (err, derived) => {
        if (err) reject(err);
        else resolve(derived);
      });
    });

    if (derivedKey.length !== expectedKey.length) return false;
    return crypto.timingSafeEqual(derivedKey, expectedKey);
  } catch {
    return false;
  }
}
