
import express from 'express';
import { createMailer } from './lib/mailer.js';
import { leadScope } from './lib/access.js';
import { runDigest } from './lib/digest.js';

const TEAMS = ['sales', 'accounts'];

export function createApp({ db, mailer = createMailer(db), clock = () => new Date() } = {}) {
  const app = express();
  app.use(express.json());

  function currentUser(req) {
    const id = Number(req.get('x-user-id'));
    if (!id) return null;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  function requireUser(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = user;
    next();
  }

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  app.get('/api/users', (req, res) => {
    res.json(db.prepare('SELECT id, name, role, team FROM users ORDER BY id').all());
  });

  // Public enquiry form with duplicate submission protection.
  app.post('/api/leads', async (req, res) => {
    const { name, email, phone, message, team, submission_id } = req.body ?? {};

    if (!name?.trim() || !email?.includes('@') || !message?.trim()) {
      return res.status(400).json({
        error: 'Name, a valid email and a message are required',
      });
    }

    const leadTeam = TEAMS.includes(team) ? team : 'sales';

    let result;

    try {
      result = db
        .prepare(`
          INSERT INTO leads
            (name, email, phone, message, team, submission_id)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        .run(
          name.trim(),
          email.trim(),
          phone ?? null,
          message.trim(),
          leadTeam,
          submission_id ?? null
        );
    } catch (error) {
      if (error.errcode === 2067 && submission_id != null) {
        const existingLead = db
          .prepare('SELECT id FROM leads WHERE submission_id = ?')
          .get(submission_id);

        if (existingLead) {
          return res.status(201).json({ id: Number(existingLead.id) });
        }
      }

      throw error;
    }

    await mailer.send({
      to: email.trim(),
      subject: 'Thanks for your enquiry',
      body: `Hi ${name.trim()}, thanks for getting in touch. Our ${leadTeam} team will reply shortly.`,
    });

    res.status(201).json({ id: Number(result.lastInsertRowid) });
  });

  // Leads today counter uses IST date boundaries.
  app.get('/api/stats', (req, res) => {
    const now = clock();
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

    const ymd = new Date(now.getTime() + IST_OFFSET_MS)
      .toISOString()
      .slice(0, 10);

    const nextDay = new Date(`${ymd}T00:00:00.000Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);

    const nextYmd = nextDay.toISOString().slice(0, 10);

    const start = new Date(`${ymd}T00:00:00+05:30`).toISOString();
    const end = new Date(`${nextYmd}T00:00:00+05:30`).toISOString();

    const { count } = db
      .prepare('SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at < ?')
      .get(start, end);

    res.json({ leadsToday: count });
  });

  // List leads with owner and notes count.
  app.get('/api/leads', requireUser, (req, res) => {
    const scope = leadScope(req.user);

    const rows = db
      .prepare(`
        SELECT
          leads.*,
          users.name AS owner_name,
          (
            SELECT COUNT(*)
            FROM notes
            WHERE notes.lead_id = leads.id
          ) AS notes_count
        FROM leads
        LEFT JOIN users ON users.id = leads.owner_id
        WHERE ${scope.where}
        ORDER BY leads.created_at DESC
      `)
      .all(...scope.params);

    res.json(rows);
  });

  // Get one lead with its notes.
  app.get('/api/leads/:id', requireUser, (req, res) => {
    const lead = db
      .prepare('SELECT * FROM leads WHERE id = ?')
      .get(Number(req.params.id));

    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const notes = db
      .prepare(`
        SELECT
          notes.id,
          COALESCE(notes.content, notes.body) AS text,
          notes.created_at,
          users.name AS author
        FROM notes
        JOIN users ON users.id = notes.author_id
        WHERE notes.lead_id = ?
        ORDER BY notes.created_at
      `)
      .all(lead.id);

    res.json({ ...lead, notes });
  });

  // Add a note to a lead.
  app.post('/api/leads/:id/notes', requireUser, (req, res) => {
    const text = req.body?.text?.trim();

    if (!text) return res.status(400).json({ error: 'Note text is required' });

    const lead = db
      .prepare('SELECT id FROM leads WHERE id = ?')
      .get(Number(req.params.id));

    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const result = db
      .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
      .run(lead.id, req.user.id, text, text);

    res.status(201).json({ id: Number(result.lastInsertRowid) });
  });

  // Called by the scheduler every morning at 9:00 AM IST.
  app.post('/api/internal/digest', async (req, res) => {
    res.json(await runDigest(db, mailer, clock()));
  });

  return app;
}
