import { digestWindow } from '../server/lib/digest.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});
test('daily digest uses correct IST date boundaries', () => {
  const now = new Date('2026-12-22T04:00:00.000Z');
  const { ymd, start, end } = digestWindow(now);

  assert.equal(ymd, '2026-12-21');
  assert.equal(start.toISOString(), '2026-12-20T18:30:00.000Z');
  assert.equal(end.toISOString(), '2026-12-21T18:29:59.999Z');
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('leads today counter is shared across app instances', async () => {
  const base = await startTestServer();
  const t1 = await startTestServer({ db: base.db });
  const t2 = await startTestServer({ db: base.db });

  try {
    await t1.request('/api/leads', {
      method: 'POST',
      body: {
        name: 'Counter Test',
        email: 'counter@mail.example',
        message: 'Testing counter',
      },
    });

    const stats = await t2.request('/api/stats');

    assert.equal(stats.body.leadsToday, 1);
  } finally {
    await t1.close();
    await t2.close();
    await base.close();
  }
});

test('admin can list leads with owner and notes count', async () => {
  const t = await startTestServer();

  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });

  const lead = await t.request('/api/leads', {
    method: 'POST',
    body: {
      name: 'Performance Test',
      email: 'performance@mail.example',
      message: 'Testing list query',
    },
  });

  const leadId = lead.body.id;

  t.db.prepare('UPDATE leads SET owner_id = 1 WHERE id = ?').run(leadId);

  t.db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)'
  ).run(leadId, 1, 'Test note', 'Test note');

  const res = await t.request('/api/leads', { userId: 1 });

  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  assert.equal(res.body[0].owner_name, 'User 1');
  assert.equal(res.body[0].notes_count, 1);

  await t.close();
});
test('notes table has an index on lead_id', async () => {
  const t = await startTestServer();

  const indexes = t.db.prepare("PRAGMA index_list('notes')").all();

  assert.ok(
    indexes.some((index) => index.name === 'idx_notes_lead_id'),
    'Expected an index on notes.lead_id'
  );

  await t.close();
});

test('sales manager cannot list accounts leads', async () => {
  const t = await startTestServer();

  try {
    addUser(t.db, { id: 1, role: 'manager', team: 'sales' });

    await t.request('/api/leads', {
      method: 'POST',
      body: {
        name: 'Sales Lead',
        email: 'sales@mail.example',
        message: 'Sales enquiry',
        team: 'sales'
      }
    });

    await t.request('/api/leads', {
      method: 'POST',
      body: {
        name: 'Accounts Lead',
        email: 'accounts@mail.example',
        message: 'Accounts enquiry',
        team: 'accounts'
      }
    });

    const res = await t.request('/api/leads', { userId: 1 });

    assert.equal(res.status, 200);
    assert.equal(res.body.length, 1);
    assert.equal(res.body[0].team, 'sales');
  } finally {
    await t.close();
  }
});

test('existing notes with body text are returned after content migration', async () => {
  const t = await startTestServer();

  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });

    const leadRes = await t.request('/api/leads', {
      method: 'POST',
      body: {
        name: 'Migration Test Lead',
        email: 'migration@mail.example',
        message: 'Test enquiry',
        team: 'sales'
      }
    });

    const leadId = leadRes.body.id;

    t.db.prepare(`
      INSERT INTO notes (lead_id, author_id, body, content)
      VALUES (?, ?, ?, NULL)
    `).run(leadId, 1, 'Existing note text');

    const res = await t.request(`/api/leads/${leadId}`, { userId: 1 });

    assert.equal(res.status, 200);
    assert.equal(res.body.notes.length, 1);
    assert.equal(res.body.notes[0].text, 'Existing note text');
  } finally {
    await t.close();
  }
});
test('duplicate enquiry submission does not create another lead or send another email', async () => {
  const t = await startTestServer();

  try {
    const payload = {
      name: 'Duplicate Test',
      email: 'duplicate@mail.example',
      message: 'Testing duplicate submission',
      submission_id: 'submission-123',
    };

    const first = await t.request('/api/leads', {
      method: 'POST',
      body: payload,
    });

    const second = await t.request('/api/leads', {
      method: 'POST',
      body: payload,
    });

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);

    assert.equal(second.body.id, first.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});