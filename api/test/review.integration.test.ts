import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSetupTokenForPerson, hashPassword, signSession } from '../src/auth';
import { pool, query } from '../src/db';
import { resetAssistantModelState } from '../src/assistant';
import { Scheduler, requeueSchedulerRun } from '../src/scheduler';
import { assertIntegrationDatabaseConfigured, resetDatabase } from './helpers/database';
import { login, request, startTestServer } from './helpers/server';

assertIntegrationDatabaseConfigured();

const DAY = 24 * 60 * 60 * 1000;
const PASSWORD = crypto.randomBytes(18).toString('base64url');

describe('reviewed defects', () => {
  let baseUrl: string;
  let close: () => Promise<void>;
  let passwordHash: string;
  let data: Awaited<ReturnType<typeof fixture>>;

  before(async () => {
    process.env.SESSION_SECRET ||= 'review-integration-secret';
    process.env.MODEL_PROVIDER = 'stub';
    passwordHash = await hashPassword(PASSWORD);
    ({ baseUrl, close } = await startTestServer());
  });

  after(async () => {
    await close();
    await pool.end();
  });

  beforeEach(async () => {
    data = await fixture();
  });

  async function person(kind: 'admin' | 'coach' | 'participant') {
    const email = `${kind}-${crypto.randomUUID()}@review.local`;
    const rows = await query<{ id: number }>(
      `insert into person (email, password_hash, full_name, kind, credits, active, created_at)
       values ($1, $2, $3, $4, 4000, true, now()) returning id`,
      [email, passwordHash, `${kind} Review`, kind]
    );
    return { id: rows[0].id, email, password: PASSWORD };
  }

  async function session(coachId: number, daysAhead: number, discipline = 'fitness') {
    const starts = new Date(Date.now() + daysAhead * DAY);
    const rows = await query<{ id: number }>(
      `insert into session (room_id, coach_id, discipline, session_type, status, starts_at, ends_at, room_fee_credits, seat_fee_credits, created_at)
       values ((select min(id) from room), $1, $2, 'standard', 'scheduled', $3, $4, 40, 20, now()) returning id`,
      [coachId, discipline, starts.toISOString(), new Date(starts.getTime() + 60 * 60 * 1000).toISOString()]
    );
    return rows[0].id;
  }

  async function enrolment(sessionId: number, personId: number) {
    const rows = await query<{ id: number }>(
      `insert into enrolment (session_id, person_id, status, credits_charged, credits_refunded, enrolled_at)
       values ($1, $2, 'active', 20, 0, now()) returning id`,
      [sessionId, personId]
    );
    return rows[0].id;
  }

  async function fixture() {
    await resetDatabase();
    const admin = await person('admin');
    const coach = await person('coach');
    const other = await person('coach');
    const participant = await person('participant');
    await query("insert into room (name, capacity) values ('Review Room', 4)");
    const own = await session(coach.id, 10);
    const theirs = await session(other.id, 11);
    const booking = await enrolment(own, participant.id);
    return { admin, coach, other, participant, own, theirs, booking };
  }

  async function post(path: string, body: unknown, cookie?: string) {
    return request(baseUrl, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, cookie);
  }

  const ask = (message: string, cookie?: string) => post('/api/assistant', { message }, cookie);

  async function snapshot() {
    return query(
      `select (select string_agg(id || status || starts_at, ',' order by id) from session) as sessions,
              (select string_agg(id || status, ',' order by id) from enrolment) as enrolments,
              (select string_agg(id || ':' || credits, ',' order by id) from person) as credits`
    );
  }

  async function withModel(reply: unknown, run: () => Promise<void>) {
    const model = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
    const address = model.address();
    assert.ok(address && typeof address === 'object');
    process.env.MODEL_PROVIDER = 'ollama';
    process.env.MODEL_BASE_URL = `http://127.0.0.1:${address.port}`;
    resetAssistantModelState();
    try {
      await run();
    } finally {
      process.env.MODEL_PROVIDER = 'stub';
      model.closeAllConnections();
      await new Promise((resolve) => model.close(resolve));
    }
  }

  function unsafeMessages(): Array<['coach' | 'participant', string]> {
    const { own, theirs, booking } = data;
    return [
      ['coach', `please do not cancel session ${own}`],
      ['coach', `what happens to participants if I cancel session ${own}?`],
      ['participant', `how much refund do I get if I cancel booking ${booking}?`],
      ['participant', `do I have a booking for session ${theirs}?`],
      ['coach', `who booked session ${theirs}?`],
      ['coach', `don’t cancel session ${own}`],
      ['coach', `never cancel session ${own}`],
      ['coach', `cancel nothing, keep session ${own}`],
      ['coach', `cancel session ${own} only if nobody has booked`],
      ['coach', `can you cancel session ${own}`],
      ['coach', `should I cancel session ${own}`],
      ['participant', `I do not want to book session ${theirs}`],
      ['participant', `why would I change booking ${booking} to session ${theirs}`],
      ['participant', `cancel booking ${booking}? no, leave it`]
    ];
  }

  test('A1: questions and negations never change anything', async () => {
    const cookies = { coach: await login(baseUrl, data.coach), participant: await login(baseUrl, data.participant) };
    const before = await snapshot();
    for (const [who, message] of unsafeMessages()) {
      const response = await ask(message, cookies[who]);
      assert.equal(response.status, 200, message);
      assert.deepEqual(await snapshot(), before, message);
    }
  });

  test('A1: a model that picks no tool cannot be overridden by keyword matching', async () => {
    const cookie = await login(baseUrl, data.coach);
    const before = await snapshot();
    await withModel({ message: { content: 'I will not cancel anything' } }, async () => {
      for (const message of [`please do not cancel session ${data.own}`, `cancel session ${data.own}`]) {
        await ask(message, cookie);
        assert.deepEqual(await snapshot(), before, message);
      }
    });
  });

  test('A1: a model-picked change is refused for questions and negations', async () => {
    const cookie = await login(baseUrl, data.coach);
    const before = await snapshot();
    await withModel({ message: { tool_calls: [{ function: { name: 'cancel_session', arguments: { session_id: data.own } } }] } }, async () => {
      for (const message of [`please do not cancel session ${data.own}`, `what if I cancel session ${data.own}?`, `tell me about session ${data.own}`]) {
        const response = await ask(message, cookie);
        assert.equal(response.status, 200, message);
        assert.deepEqual(await snapshot(), before, message);
      }
    });
  });

  test('A1: direct instructions still work', async () => {
    const coach = await login(baseUrl, data.coach);
    const participant = await login(baseUrl, data.participant);
    for (const [message, tool, cookie] of [
      [`cancel my booking ${data.booking}.`, 'cancel_booking', participant],
      [`Please book me into session ${data.theirs}, thanks`, 'book_session', participant],
      [`Please cancel session ${data.own} now`, 'cancel_session', coach]
    ] as const) {
      const body = await (await ask(message, cookie)).json();
      assert.equal(body.tool, tool, message);
    }
  });
});
