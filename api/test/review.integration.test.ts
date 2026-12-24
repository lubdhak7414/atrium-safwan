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
       values ((select id from room where name = 'Review Room'), $1, $2, 'standard', 'scheduled', $3, $4, 40, 20, now()) returning id`,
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

  test('A2: a failed digest is retried, then skipped over so later days still go out', async () => {
    let broken = true;
    const calls: string[] = [];
    const scheduler = new Scheduler(async (_client, _job, date) => {
      calls.push(date);
      if (broken && date === '2030-01-02') throw new Error('injected');
    });
    await scheduler.reconcileJob('coach_digest', '2030-01-01', new Date('2030-01-01T05:00:00Z'));
    for (let day = 1; day <= 5; day += 1) {
      await scheduler.reconcileJob('coach_digest', `2030-01-0${day}`, new Date(`2030-01-0${day}T06:00:00Z`));
    }
    await scheduler.reconcileJob('coach_digest', '2030-01-06', new Date('2030-01-06T05:00:00Z'));
    const rows = await query<{ day: string; status: string }>("select local_day::text as day, status from job_run order by local_day");
    assert.equal(rows[0].status, 'failed');
    assert.deepEqual(rows.slice(1).map((row) => row.status), ['completed', 'completed', 'completed', 'completed', 'completed']);

    // A requeued day behind the watermark still runs.
    broken = false;
    assert.equal(await requeueSchedulerRun('coach_digest', '2030-01-02'), true);
    calls.length = 0;
    await scheduler.reconcileJob('coach_digest', '2030-01-06', new Date('2031-01-01T00:00:00Z'));
    assert.equal(calls[0], '2030-01-02');
    assert.equal((await query("select 1 from job_run where local_day = '2030-01-02' and status = 'completed'")).length, 1);
  });

  test('A2: a requeued day that fails again is retried', async () => {
    let failures = 6;
    const scheduler = new Scheduler(async (_client, _job, date) => {
      if (date === '2030-01-02' && failures > 0) {
        failures -= 1;
        throw new Error('injected');
      }
    });
    await scheduler.reconcileJob('coach_digest', '2030-01-01', new Date('2030-01-01T05:00:00Z'));
    for (let day = 1; day <= 6; day += 1) {
      await scheduler.reconcileJob('coach_digest', `2030-01-0${day}`, new Date(`2030-01-0${day}T06:00:00Z`));
    }
    assert.equal(await requeueSchedulerRun('coach_digest', '2030-01-02'), true);
    await scheduler.reconcileJob('coach_digest', '2030-01-06', new Date('2031-01-01T00:00:00Z'));
    await scheduler.reconcileJob('coach_digest', '2030-01-06', new Date('2031-01-02T00:00:00Z'));
    assert.equal((await query("select 1 from job_run where local_day = '2030-01-02' and status = 'completed'")).length, 1);
  });

  test('A1: a booking command may carry a name and email, but not a condition', async () => {
    const before = await snapshot();
    for (const message of [
      `book session ${data.theirs} name: Jane if it is free`,
      `book session ${data.theirs} name: Jane don't`
    ]) {
      await withModel(
        { message: { tool_calls: [{ function: { name: 'book_session', arguments: { session_id: data.theirs, email: 'a@b.example', full_name: 'Jane' } } }] } },
        async () => {
          assert.equal((await (await ask(message)).json()).tool, undefined, message);
        }
      );
      assert.equal((await (await ask(message)).json()).tool, undefined, message);
    }
    assert.deepEqual(await snapshot(), before);

    for (const message of [
      `book session ${data.theirs}, email: one@booking.example, name: Maria de la Cruz`,
      `book session ${data.theirs} with my email two@booking.example and my name: Dr. J. Smith`,
      `book session ${data.theirs}, name: \u09b8\u09c1\u09ae\u09a8, email: three@booking.example`
    ]) {
      assert.equal((await (await ask(message)).json()).tool, 'book_session', message);
    }
  });

  test('A2: the running scheduler wakes between midnights', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let wakes = 0;
    const scheduler = new Scheduler();
    scheduler.reconcileAll = async () => { wakes += 1; };
    scheduler.start();
    t.mock.timers.tick(60_000);
    await scheduler.stop();
    assert.equal(wakes, 1);
  });

  test('A3: the teaching coach and participants hear about administrator changes', async () => {
    const admin = await login(baseUrl, data.admin);
    const date = new Date(Date.now() + 20 * DAY);
    if (date.getUTCDay() === 0) date.setUTCDate(date.getUTCDate() + 1);
    const room = (await query<{ id: number }>('select id from room where name = \'Review Room\''))[0].id;
    const moved = await post(`/api/sessions/${data.own}/reschedule`, { room_id: room, local_date: date.toISOString().slice(0, 10), local_start_time: '10:00', local_end_time: '11:00' }, admin);
    assert.equal(moved.status, 200);
    const mail = () => query<{ recipient: string; event_type: string }>('select recipient, event_type from email_outbox');
    let rows = await mail();
    assert.ok(rows.some((row) => row.recipient === data.coach.email), 'coach reschedule mail');
    assert.ok(rows.some((row) => row.recipient === data.participant.email), 'participant reschedule mail');
    await query('delete from email_outbox');
    assert.equal((await post(`/api/sessions/${data.own}/cancel`, {}, admin)).status, 200);
    rows = await mail();
    assert.ok(rows.some((row) => row.recipient === data.coach.email), 'coach cancel mail');
  });

  test('A5: session detail carries places and ownership', async () => {
    const coach = await login(baseUrl, data.coach);
    const own = await (await request(baseUrl, `/api/sessions/${data.own}`, {}, coach)).json();
    assert.equal(own.is_own_session, true);
    assert.equal(own.places_remaining, 3);
    const participant = await (await request(baseUrl, `/api/sessions/${data.own}`, {}, await login(baseUrl, data.participant))).json();
    assert.equal(participant.places_remaining, 3);
  });

  test('A7: signing up again replaces an expired, never-used setup link only', async () => {
    const email = `${crypto.randomUUID()}@review.local`;
    const signup = () => post('/api/signup', { email, full_name: 'Late Person' });
    const tokens = async () => Number((await query<{ count: string }>('select count(*) from password_setup_token'))[0].count);
    assert.equal((await signup()).status, 200);
    assert.equal((await signup()).status, 200);
    assert.equal(await tokens(), 1);
    await query("update password_setup_token set expires_at = now() - interval '1 minute'");
    assert.deepEqual(await (await signup()).json(), { status: 'received' });
    assert.equal(await tokens(), 2);
    assert.equal((await query('select 1 from email_outbox where recipient = $1', [email])).length, 2);
    await query("update password_setup_token set expires_at = now() - interval '1 minute', consumed_at = now()");
    await signup();
    // Accounts that never had a setup link already hold a password.
    await post('/api/signup', { email: data.participant.email, full_name: 'Probe' });
    assert.equal(await tokens(), 2);
  });

  test('A8: guesses across many accounts from one address are limited', async () => {
    // A forwarded address of its own, so the spent limit does not affect other tests.
    process.env.TRUST_PROXY = '1';
    const proxied = await startTestServer();
    delete process.env.TRUST_PROXY;
    const statuses: number[] = [];
    for (let i = 0; i < 101; i += 1) {
      statuses.push((await request(proxied.baseUrl, '/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
        body: JSON.stringify({ email: `spray${i}@review.local`, password: 'wrong-password' })
      })).status);
    }
    await proxied.close();
    assert.equal(statuses[0], 401);
    assert.equal(statuses[100], 429);
  });

  test('A9: oversized ids and odd input are client errors', async () => {
    const admin = await login(baseUrl, data.admin);
    const participant = await login(baseUrl, data.participant);
    const huge = 99999999999;
    for (const response of [
      await request(baseUrl, `/api/sessions/${huge}`, {}, admin),
      await post(`/api/sessions/${huge}/enrol`, {}, participant),
      await request(baseUrl, `/api/people/${huge}`, { method: 'DELETE' }, admin),
      await post(`/api/enrolments/${data.booking}/change`, { destination_session_id: huge }, participant),
      await post('/api/assistant', { message: 'book', tool: 'book_session', input: { session_id: huge } }, participant),
      await post('/api/login', { email: 'a\u0000@b.com', password: 'x' }),
      await post('/api/signup', { email: 'a\u0000@b.com', full_name: 'x' }),
      await request(baseUrl, '/api/sessions?from=0000-01-01T00:00:00Z')
    ]) {
      assert.ok(response.status >= 400 && response.status < 500, `${response.url} ${response.status}`);
    }
  });

  test('A11: coach replies cover the sessions they teach and missing sessions', async () => {
    const coach = await login(baseUrl, data.coach);
    const mine = await (await ask('show my sessions', coach)).json();
    assert.equal(mine.tool, 'search_sessions');
    assert.deepEqual(mine.data.sessions.map((row: { id: number }) => row.id), [data.own]);
    for (const id of [999999, data.theirs]) {
      const detail = await (await post('/api/assistant', { message: 'detail', tool: 'coach_session_detail', input: { session_id: id } }, coach)).json();
      assert.doesNotMatch(detail.reply, /attendee list/i);
    }
  });

  test('A12 and A13: cancelled sessions cannot be promoted; dev setup accepts any email case', async () => {
    const admin = await login(baseUrl, data.admin);
    await query("update session set status = 'cancelled' where id = $1", [data.own]);
    assert.equal((await post(`/api/sessions/${data.own}/promotion`, { promoted: true }, admin)).status, 409);
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      assert.equal((await post('/api/dev/setup-token', { email: data.participant.email.toUpperCase() })).status, 200);
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  test('a password change signs out earlier logins', async () => {
    const old = await login(baseUrl, data.participant);
    const { token } = await createSetupTokenForPerson(data.participant.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const password = crypto.randomBytes(18).toString('base64url');
    assert.equal((await post('/api/dev/setup-password', { token, password })).status, 200);
    assert.equal((await request(baseUrl, '/api/me', {}, old)).status, 401);
    const fresh = await login(baseUrl, { email: data.participant.email, password });
    const me = await request(baseUrl, '/api/me', {}, fresh);
    assert.equal(me.status, 200);
    assert.equal('password_changed_at' in (await me.json()), false);
    assert.equal((await request(baseUrl, '/api/me', {}, `atrium_session=${signSession(data.participant.id, Date.now() - 60_000)}`)).status, 401);
  });

  test("a deactivated coach's sessions take no new bookings", async () => {
    await query('update person set active = false where id = $1', [data.other.id]);
    const participant = await login(baseUrl, data.participant);
    const before = await snapshot();
    assert.equal((await post(`/api/sessions/${data.theirs}/enrol`, {}, participant)).status, 409);
    assert.equal((await post(`/api/enrolments/${data.booking}/change`, { destination_session_id: data.theirs }, participant)).status, 409);
    for (const email of [data.participant.email, `${crypto.randomUUID()}@review.local`]) {
      const response = await post('/api/assistant', { message: 'book', tool: 'book_session', input: { session_id: data.theirs, email, full_name: 'N' } });
      assert.equal(response.status, 409);
    }
    assert.deepEqual(await snapshot(), before);
  });
});
