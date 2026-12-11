import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const sessionSeconds = 7 * 24 * 60 * 60;
const retryWindow = 60_000;
const keyLength = 32;
const scryptOptions = { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };

export async function passwordHash(password) {
  const salt = randomBytes(16);
  const hash = await derive(password, salt, keyLength, scryptOptions);
  return salt.toString('hex') + ':' + hash.toString('hex');
}

export function createAuth({ authPath, password, secure }) {
  if (!/^[0-9a-f]{32}:[0-9a-f]{64}$/.test(password)) {
    throw new Error('LEDGER_PASSWORD_HASH 无效，请用 npm run credentials 生成');
  }
  const [salt, expected] = password.split(':').map(part => Buffer.from(part, 'hex'));
  const db = new DatabaseSync(authPath);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, expires INTEGER NOT NULL, password_version TEXT NOT NULL
    ) STRICT;
  `);
  const cookieName = secure ? '__Host-ledger' : 'ledger_local';
  const cookieFlags = '; Path=/; HttpOnly; SameSite=Strict' + (secure ? '; Secure' : '');
  const version = fingerprint(password);
  const find = db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires > ? AND password_version = ?');
  const create = db.prepare('INSERT INTO sessions VALUES (?, ?, ?)');
  const clear = db.prepare('DELETE FROM sessions WHERE token_hash = ?');
  const prune = db.prepare('DELETE FROM sessions WHERE expires <= ? OR password_version <> ?');
  let nextWindow = 0;
  let failures = 0;
  let verifying = false;

  function sessionKey(request) {
    const parts = (request.headers.cookie ?? '').split(';').map(part => part.trim());
    const cookie = parts.find(part => part.startsWith(cookieName + '='));
    const token = cookie?.slice(cookieName.length + 1);
    return /^[0-9a-f]{64}$/.test(token) ? fingerprint(token) : null;
  }

  return {
    active(request) {
      const key = sessionKey(request);
      return Boolean(key && find.get(key, Date.now(), version));
    },
    async login(password, response) {
      if (typeof password !== 'string' || password.length < 1 || password.length > 128) return 401;
      const now = Date.now();
      if (now >= nextWindow) {
        failures = 0;
        nextWindow = now + retryWindow;
      }
      if (verifying || failures >= 5) {
        response.setHeader('Retry-After', String(Math.max(1, Math.ceil((nextWindow - now) / 1000))));
        return 429;
      }
      verifying = true;
      try {
        const actual = await derive(password, salt, keyLength, scryptOptions);
        if (!timingSafeEqual(expected, actual)) {
          failures += 1;
          return 401;
        }
        failures = 0;
        const token = randomBytes(keyLength).toString('hex');
        prune.run(now, version);
        create.run(fingerprint(token), now + sessionSeconds * 1000, version);
        response.setHeader('Set-Cookie', cookieName + '=' + token + '; Max-Age=' + sessionSeconds + cookieFlags);
        return 200;
      } finally {
        verifying = false;
      }
    },
    logout(request, response) {
      const key = sessionKey(request);
      if (key) clear.run(key);
      response.setHeader('Set-Cookie', cookieName + '=; Max-Age=0' + cookieFlags);
    },
  };
}

function fingerprint(value) {
  return createHash('sha256').update(value).digest('hex');
}
