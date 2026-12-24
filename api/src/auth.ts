import crypto from 'node:crypto';
import { Request, Response, NextFunction } from 'express';
import argon2 from 'argon2';
import { z } from 'zod';
import { query } from './db';
import { withTransaction } from './db';
import { webBaseUrl } from './config';
import { Role } from './permissions';
import { parseRequest } from './validation';
import { slidingWindowLimit } from './rateLimit';

export const SESSION_COOKIE = 'atrium_session';

const SESSION_MAX_AGE_MS = 1000 * 60 * 60 * 12;
const SETUP_TOKEN_MAX_AGE_MS = 1000 * 60 * 30;
const AUTH_FAILURE = 'invalid email or password';
const SETUP_FAILURE = 'invalid, expired, or already used setup token';
const MIN_PASSWORD_LENGTH = 8;
const LOGIN_WINDOW_MS = 1000 * 60 * 15;
const LOGIN_ATTEMPT_LIMIT = 10;
const loginAttempts = new Map<string, number[]>();
// Catches one address guessing across many accounts. Higher than the per-account
// limit because a whole centre can share an address.
const ADDRESS_ATTEMPT_LIMIT = 100;
const addressAttempts = new Map<string, number[]>();

const loginSchema = z.object({
  email: z.string().trim().min(1),
  password: z.string().min(1)
}).strict();

const setupTokenSchema = z.object({
  email: z.string().trim().min(1)
}).strict();

const redeemBodySchema = z.object({
  token: z.string().min(1).optional(),
  password: z.string().min(1).optional()
}).strict().optional();

const redeemQuerySchema = z.object({
  token: z.string().min(1).optional()
}).strict();

export function sessionSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret === 'change-me') {
    throw new Error('SESSION_SECRET must be set to a non-default value');
  }
  return secret;
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id });
}

function safeEqual(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function isLegacyPasswordHash(passwordHash: string): boolean {
  return /^[0-9a-f]{64}$/.test(passwordHash);
}

async function verifyPassword(password: string, passwordHash: string): Promise<{ valid: boolean; legacy: boolean }> {
  if (isLegacyPasswordHash(passwordHash)) {
    const expected = Buffer.from(passwordHash, 'hex');
    const actual = crypto.createHash('sha256').update(password).digest();
    return { valid: safeEqual(actual, expected), legacy: true };
  }

  try {
    return { valid: await argon2.verify(passwordHash, password), legacy: false };
  } catch {
    return { valid: false, legacy: false };
  }
}

let unknownAccountHash: Promise<string> | undefined;

// Spend the same password work on unknown accounts, so response time does not
// reveal which emails are registered.
async function rejectAfterPasswordWork(password: string, res: Response): Promise<void> {
  unknownAccountHash ??= hashPassword(crypto.randomBytes(32).toString('base64url'));
  await verifyPassword(password, await unknownAccountHash);
  res.status(401).json({ error: AUTH_FAILURE });
}

export function signSession(personId: number, issuedAt: number = Date.now()): string {
  const payload = `${personId}.${issuedAt}`;
  const mac = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('hex');
  return `${payload}.${mac}`;
}

export function readSession(cookie: string | undefined): { personId: number; issuedAt: number } | null {
  if (!cookie) return null;

  const parts = cookie.split('.');
  if (parts.length !== 3) return null;

  const payload = `${parts[0]}.${parts[1]}`;
  const expectedMac = crypto.createHmac('sha256', sessionSecret()).update(payload).digest();
  const suppliedMac = Buffer.from(parts[2], 'hex');
  if (!safeEqual(expectedMac, suppliedMac)) return null;

  const personId = Number(parts[0]);
  const issuedAt = Number(parts[1]);
  if (!Number.isSafeInteger(personId) || !Number.isSafeInteger(issuedAt)) return null;
  const now = Date.now();
  if (issuedAt > now || now - issuedAt > SESSION_MAX_AGE_MS) return null;

  return { personId, issuedAt };
}

// The signed-in person, unless deactivated or the password changed since sign-in.
async function sessionPerson(session: { personId: number; issuedAt: number }): Promise<any> {
  const [person] = await query(
    'select id, email, full_name, kind, credits, active, password_changed_at from person where id = $1',
    [session.personId]
  );
  if (!person || !person.active) return null;
  const { password_changed_at: changedAt, ...visible } = person;
  if (changedAt && session.issuedAt < new Date(changedAt).getTime()) return null;
  return visible;
}

export async function requireSession(req: Request, res: Response, next: NextFunction): Promise<void> {
  const session = readSession(req.cookies ? req.cookies[SESSION_COOKIE] : undefined);
  if (!session) {
    res.status(401).json({ error: 'not signed in' });
    return;
  }

  try {
    const person = await sessionPerson(session);
    if (!person) {
      res.status(401).json({ error: 'not signed in' });
      return;
    }
    res.locals.personId = person.id;
    res.locals.person = person;
    next();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'could not authenticate the request' });
  }
}

export function requireRole(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const person = res.locals.person;
    if (!person || !roles.includes(person.kind)) {
      res.status(403).json({ error: 'insufficient permissions' });
      return;
    }
    next();
  };
}

export async function optionalSession(req: Request, res: Response, next: NextFunction): Promise<void> {
  const session = readSession(req.cookies ? req.cookies[SESSION_COOKIE] : undefined);
  if (!session) {
    next();
    return;
  }

  try {
    const person = await sessionPerson(session);
    if (person) {
      res.locals.personId = person.id;
      res.locals.person = person;
    }
    next();
  } catch (err) {
    console.error(err);
    next();
  }
}

export async function login(req: Request, res: Response): Promise<void> {
  const input = parseRequest(loginSchema, req.body, res);
  if (!input) return;
  const email = input.email.trim().toLowerCase();
  const { password } = input;

  // Counted before verification so parallel guesses cannot slip past the limit;
  // a successful sign-in clears the counter.
  const address = req.ip || 'unknown';
  const attemptKey = `${address}|${email}`;
  if (slidingWindowLimit(attemptKey, loginAttempts, LOGIN_WINDOW_MS, LOGIN_ATTEMPT_LIMIT)
    || slidingWindowLimit(address, addressAttempts, LOGIN_WINDOW_MS, ADDRESS_ATTEMPT_LIMIT)) {
    res.status(429).json({ error: 'too many sign-in attempts; try again later' });
    return;
  }

  try {
    // Dated before the password is read, so a reset racing this sign-in wins.
    const startedAt = Date.now();
    const people = await query(
      'select id, email, full_name, kind, password_hash, active from person where email = $1',
      [email]
    );

    const person = people[0];
    if (!person || !person.active) {
      await rejectAfterPasswordWork(password, res);
      return;
    }

    const verification = await verifyPassword(password, person.password_hash);
    if (!verification.valid) {
      if (String(person.password_hash).startsWith('$argon2')) {
        res.status(401).json({ error: AUTH_FAILURE });
      } else {
        // Legacy or missing hashes fail instantly, which would give the account away.
        await rejectAfterPasswordWork(password, res);
      }
      return;
    }

    if (verification.legacy) {
      const upgradedHash = await hashPassword(password);
      const upgraded = await query(
        'update person set password_hash = $1 where id = $2 and password_hash = $3 returning id',
        [upgradedHash, person.id, person.password_hash]
      );
      if (upgraded.length !== 1) {
        res.status(401).json({ error: AUTH_FAILURE });
        return;
      }
    }

    loginAttempts.delete(attemptKey);
    // Successful sign-ins do not count against the shared address.
    addressAttempts.get(address)?.pop();
    res.cookie(SESSION_COOKIE, signSession(person.id, startedAt), {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: SESSION_MAX_AGE_MS
    });

    res.json({
      id: person.id,
      email: person.email,
      full_name: person.full_name,
      kind: person.kind
    });
  } catch (err) {
    if ((err as { code?: string }).code === '22021') {
      res.status(400).json({ error: 'invalid email or password' });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'could not sign in' });
  }
}

function isLocalhostRequest(req: Request): boolean {
  if (process.env.NODE_ENV !== 'development') return false;

  const hostname = req.hostname.toLowerCase();
  const address = (req.ip || req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return ['localhost', '127.0.0.1', '::1'].includes(hostname)
    && ['127.0.0.1', '::1'].includes(address);
}

function tokenHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

type SetupTokenDb = { query: (text: string, params: unknown[]) => Promise<unknown> };

async function insertSetupToken(db: SetupTokenDb, personId: number): Promise<{ token: string; expiresAt: Date }> {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SETUP_TOKEN_MAX_AGE_MS);
  await db.query(
    'insert into password_setup_token (token_hash, person_id, expires_at) values ($1, $2, $3)',
    [tokenHash(token), personId, expiresAt]
  );
  return { token, expiresAt };
}

export function createSetupTokenForClient(client: import('pg').PoolClient, personId: number): Promise<{ token: string; expiresAt: Date }> {
  return insertSetupToken(client, personId);
}

export function createSetupTokenForPerson(personId: number): Promise<{ token: string; expiresAt: Date }> {
  return insertSetupToken({ query }, personId);
}

export async function issueSetupToken(req: Request, res: Response): Promise<void> {
  if (!isLocalhostRequest(req)) {
    res.status(404).json({ error: 'not found' });
    return;
  }

  const input = parseRequest(setupTokenSchema, req.body, res);
  if (!input) return;
  const { email } = input;

  try {
    const people = await query(
      'select id from person where email = $1 and active = true',
      [email.toLowerCase()]
    );
    if (people.length === 0) {
      res.status(404).json({ error: 'no active seed account found' });
      return;
    }

    const { token, expiresAt } = await createSetupTokenForPerson(people[0].id);
    res.json({
      setup_url: `${webBaseUrl()}/setup-password?token=${encodeURIComponent(token)}`,
      expires_at: expiresAt.toISOString()
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'could not issue a setup token' });
  }
}

export async function setupPasswordInfo(req: Request, res: Response): Promise<void> {
  const queryInput = parseRequest(redeemQuerySchema, req.query, res);
  if (!queryInput) return;
  const { token } = queryInput;
  if (!token) {
    res.status(400).json({ error: 'token is required' });
    return;
  }

  try {
    const rows = await query<{ email: string }>(
      `select p.email
         from password_setup_token t
         join person p on p.id = t.person_id
        where t.token_hash = $1
          and t.consumed_at is null
          and t.expires_at > now()`,
      [tokenHash(token)]
    );
    if (rows.length === 0) {
      res.status(404).json({ error: SETUP_FAILURE });
      return;
    }
    res.json({ email: rows[0].email });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'could not resolve the setup token' });
  }
}

export async function redeemSetupToken(req: Request, res: Response): Promise<void> {
  const body = parseRequest(redeemBodySchema, req.body, res);
  if (body === null) return;
  const queryInput = parseRequest(redeemQuerySchema, req.query, res);
  if (!queryInput) return;
  const token = body?.token ?? queryInput.token;
  const password = body?.password;
  if (!token || !password) {
    res.status(400).json({ error: 'token and password are required' });
    return;
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    res.status(400).json({ error: `password must be at least ${MIN_PASSWORD_LENGTH} characters` });
    return;
  }

  try {
    const valid = await query('select 1 from password_setup_token where token_hash = $1 and consumed_at is null and expires_at > now()', [tokenHash(token)]);
    if (valid.length === 0) {
      res.status(409).json({ error: SETUP_FAILURE });
      return;
    }
    const passwordHash = await hashPassword(password);
    await withTransaction(async (client) => {
      const consumed = await client.query<{ person_id: number }>(
        `update password_setup_token
            set consumed_at = now()
          where token_hash = $1
            and consumed_at is null
            and expires_at > now()
          returning person_id`,
        [tokenHash(token)]
      );

      if (consumed.rowCount !== 1) {
        const error = new Error(SETUP_FAILURE);
        error.name = 'SetupTokenError';
        throw error;
      }

      const updated = await client.query(
        'update person set password_hash = $1, password_changed_at = $3 where id = $2 and active = true returning id',
        [passwordHash, consumed.rows[0].person_id, new Date()]
      );
      if (updated.rowCount !== 1) {
        const error = new Error(SETUP_FAILURE);
        error.name = 'SetupTokenError';
        throw error;
      }

      // Any other outstanding link for this account stops working too.
      await client.query(
        'update password_setup_token set consumed_at = now() where person_id = $1 and consumed_at is null',
        [consumed.rows[0].person_id]
      );
    });

    res.json({ password_set: true });
  } catch (err) {
    if (err instanceof Error && err.name === 'SetupTokenError') {
      res.status(409).json({ error: SETUP_FAILURE });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'could not set the password' });
  }
}

export function logout(_req: Request, res: Response): void {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ signed_out: true });
}

export function me(_req: Request, res: Response): void {
  res.json(res.locals.person);
}
