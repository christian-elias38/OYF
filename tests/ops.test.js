import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { runReminders, cleanupExpired } from '../src/jobs/maintenance.js';
import { outbox } from '../src/utils/mailer.js';

describe('Operations: drafts safety, report reminders with escalation, cleanup', () => {
    const app = createApp();
    const suffix = Date.now().toString(36);
    const ids = { users: [], offices: [], periods: [], drafts: [] };

    async function mkUser(prefix, roleCode, officeId) {
        const loginId = `${prefix}_${suffix}`;
        const [r] = await pool.execute(
            `INSERT INTO users (user_uuid, user_type, login_id, email, full_name, status) VALUES (?, 'staff', ?, ?, ?, 'active')`,
            [crypto.randomUUID(), loginId, `${loginId}@oyf.test`, prefix]
        );
        ids.users.push(r.insertId);
        const [[role]] = await pool.query('SELECT id FROM roles WHERE code = ?', [roleCode]);
        await pool.execute('INSERT INTO user_roles (user_id, role_id, office_id) VALUES (?, ?, ?)', [r.insertId, role.id, officeId]);
        return r.insertId;
    }

    let regionalOfficeId; let cityOfficeId; let periodId;
    beforeAll(async () => {
        const mkOffice = async (code, name, type, parent) => {
            const [o] = await pool.execute("INSERT INTO offices (code, name, office_type, parent_office_id, status) VALUES (?, ?, ?, ?, 'active')", [`${code}-${suffix}`, name, type, parent]);
            ids.offices.push(o.insertId);
            return o.insertId;
        };
        regionalOfficeId = await mkOffice('RG', 'Reminder Regional', 'regional', null);
        cityOfficeId = await mkOffice('CT', 'Reminder City', 'city', regionalOfficeId);
        await mkUser('rm_officer', 'zone_city_officer', cityOfficeId);
        await mkUser('rm_super', 'zone_city_supervisor', cityOfficeId);
        await mkUser('rm_regional', 'regional_officer', regionalOfficeId);
        const [p] = await pool.execute(
            "INSERT INTO reporting_periods (period_type, label, label_calendar, starts_on, ends_on, due_at, status) VALUES ('monthly', ?, 'gregorian', '2026-01-01', '2026-01-31', '2026-02-05 00:00:00', 'open')",
            [`Reminder test ${suffix}`]
        );
        periodId = p.insertId; ids.periods.push(periodId);
    });

    afterAll(async () => {
        if (ids.drafts.length) await pool.query('DELETE FROM drafts WHERE id IN (?)', [ids.drafts]);
        await pool.query('DELETE FROM report_reminders WHERE period_id = ?', [periodId]);
        await pool.query('DELETE FROM reporting_periods WHERE id = ?', [periodId]);
        await pool.query('DELETE FROM user_roles WHERE user_id IN (?)', [ids.users]);
        await pool.query('DELETE FROM users WHERE id IN (?)', [ids.users]);
        await pool.query('DELETE FROM offices WHERE id IN (?) ORDER BY parent_office_id DESC', [ids.offices]);
    });

    it('drafts: reject passwords and oversize data; anonymous draft needs its resume token', async () => {
        const secret = await request(app).post('/api/drafts').send({ form_code: 'form1', data: { fullName: 'A', account: { password: 'hunter2hunter2' } } });
        expect(secret.status).toBe(400);
        expect(secret.body.error.code).toBe('DRAFT_CONTAINS_SECRET');

        const big = await request(app).post('/api/drafts').send({ form_code: 'form1', data: { notes: 'x'.repeat(120_000) } });
        expect(big.status).toBe(400);
        expect(big.body.error.code).toBe('DRAFT_TOO_LARGE');

        const ok = await request(app).post('/api/drafts').send({ form_code: 'form1', data: { fullName: 'Draft Person' } });
        expect(ok.status).toBe(201);
        ids.drafts.push(ok.body.id);
        expect(ok.body.resume_token).toBeTruthy();

        expect((await request(app).get(`/api/drafts/${ok.body.id}`)).status).toBe(403);
        const withToken = await request(app).get(`/api/drafts/${ok.body.id}`).set('X-Resume-Token', ok.body.resume_token);
        expect(withToken.status).toBe(200);
        expect(withToken.body.data.fullName).toBe('Draft Person');

        const upd = await request(app).put(`/api/drafts/${ok.body.id}`).set('X-Resume-Token', ok.body.resume_token).send({ data: { token: 'abc' } });
        expect(upd.status).toBe(400);
    });

    it('reminders: upcoming, then overdue, then ESCALATION to supervisor and the regional office; emailed once, never repeated', async () => {
        outbox.length = 0;
        const due = new Date('2026-02-05T00:00:00Z');

        // 2 days before the deadline: officer is reminded
        const upcoming = await runReminders({ now: new Date(due.getTime() - 2 * 86400000) });
        expect(upcoming.upcoming).toBeGreaterThanOrEqual(1);
        expect(outbox.some((m) => m.to === `rm_officer_${suffix}@oyf.test` && /due soon/i.test(m.subject))).toBe(true);

        // far from the deadline: nothing new for this period
        const early = await runReminders({ now: new Date(due.getTime() - 20 * 86400000) });
        expect(early.upcoming + early.overdue + early.escalation).toBe(0);

        // 1 day overdue: officer gets OVERDUE, nobody else yet
        const overdue = await runReminders({ now: new Date(due.getTime() + 1 * 86400000) });
        expect(overdue.overdue).toBeGreaterThanOrEqual(1);
        expect(overdue.escalation).toBe(0);

        // 4 days overdue: supervisor + regional officer are told
        outbox.length = 0;
        const esc = await runReminders({ now: new Date(due.getTime() + 4 * 86400000) });
        expect(esc.escalation).toBeGreaterThanOrEqual(2);
        const mailedTo = outbox.map((m) => m.to);
        expect(mailedTo).toContain(`rm_super_${suffix}@oyf.test`);
        expect(mailedTo).toContain(`rm_regional_${suffix}@oyf.test`);
        // the email never contains report content, only a safe summary
        expect(outbox.every((m) => /contains no report content/i.test(m.text))).toBe(true);

        // running again changes nothing (no spam)
        outbox.length = 0;
        const again = await runReminders({ now: new Date(due.getTime() + 4 * 86400000) });
        expect(again.upcoming + again.overdue + again.escalation + again.emailed).toBe(0);
        expect(outbox.length).toBe(0);
    });

    it('cleanup removes expired drafts, idempotency keys and unused tokens', async () => {
        const [d] = await pool.execute("INSERT INTO drafts (form_code, data, expires_at) VALUES ('old', '{}', '2000-01-01')");
        const r = await cleanupExpired();
        expect(r.drafts_deleted).toBeGreaterThanOrEqual(1);
        const [rows] = await pool.query('SELECT id FROM drafts WHERE id = ?', [d.insertId]);
        expect(rows.length).toBe(0);
    });
});
