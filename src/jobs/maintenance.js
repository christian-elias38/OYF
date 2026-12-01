// Scheduled work: report reminders (with overdue escalation) and cleanup of expired rows.
import { pool } from '../config/db.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { sendMail } from '../utils/mailer.js';

const DAY = 86400 * 1000;
const UPCOMING_WINDOW_DAYS = 3; // "upcoming" reminders go out this many days before the deadline
const ESCALATE_AFTER_DAYS = 3;  // overdue this long -> supervisors and the parent (regional) office are told too

export async function cleanupExpired(db = pool) {
    const nowSec = Math.floor(Date.now() / 1000);
    const [s] = await db.execute('DELETE FROM sessions WHERE expires <= ?', [nowSec]);
    const [d] = await db.execute('DELETE FROM drafts WHERE expires_at <= UTC_TIMESTAMP(3)');
    const [i] = await db.execute('DELETE FROM idempotency_keys WHERE expires_at <= UTC_TIMESTAMP(3)');
    const [t] = await db.execute('DELETE FROM account_tokens WHERE expires_at <= UTC_TIMESTAMP(3) AND used_at IS NULL');
    return { sessions_deleted: s.affectedRows, drafts_deleted: d.affectedRows, idempotency_keys_deleted: i.affectedRows, expired_tokens_deleted: t.affectedRows };
}

const SUBJECT = {
    upcoming: (p) => `OYF report due soon: ${p}`,
    overdue: (p) => `OYF report OVERDUE: ${p}`,
    escalation: (p, o) => `OYF escalation: ${o} has not submitted its report for ${p}`,
};

/**
 * Creates reminders for offices whose report is missing / still a draft / returned, and emails them (when SMTP is set).
 * Each (office, period, type, person) is created once, so running this daily never spams.
 * `now` can be passed in tests.
 */
export async function runReminders({ db = pool, now = new Date(), deliver = true } = {}) {
    const [periods] = await db.query("SELECT id, label, due_at FROM reporting_periods WHERE status = 'open'");
    const created = { upcoming: 0, overdue: 0, escalation: 0, emailed: 0 };

    for (const period of periods) {
        const due = new Date(period.due_at);
        const overdueDays = (now - due) / DAY;
        const type = overdueDays > 0 ? 'overdue' : (due - now) / DAY <= UPCOMING_WINDOW_DAYS ? 'upcoming' : null;
        if (!type) continue;

        // Offices that still owe this period's report, and their active officers.
        const [officers] = await db.query(
            `SELECT o.id AS office_id, o.name AS office_name, o.parent_office_id, u.id AS user_id, u.email
         FROM offices o
         JOIN user_roles ur ON ur.office_id = o.id
         JOIN roles r ON r.id = ur.role_id AND r.code = 'zone_city_officer'
         JOIN users u ON u.id = ur.user_id AND u.status = 'active'
         LEFT JOIN reports rep ON rep.office_id = o.id AND rep.period_id = ?
        WHERE o.status = 'active' AND (rep.id IS NULL OR rep.status IN ('draft','returned'))`,
            [period.id]
        );

        const targets = officers.map((x) => ({ ...x, type }));

        if (type === 'overdue' && overdueDays >= ESCALATE_AFTER_DAYS) {
            const owing = [...new Map(officers.map((x) => [x.office_id, x])).values()];
            for (const off of owing) {
                const [bosses] = await db.query(
                    `SELECT u.id AS user_id, u.email FROM user_roles ur
             JOIN roles r ON r.id = ur.role_id JOIN users u ON u.id = ur.user_id AND u.status = 'active'
            WHERE (r.code = 'zone_city_supervisor' AND ur.office_id = ?)
               OR (r.code = 'regional_officer' AND ur.office_id = ? AND ? IS NOT NULL)`,
                    [off.office_id, off.parent_office_id, off.parent_office_id]
                );
                for (const b of bosses) targets.push({ office_id: off.office_id, office_name: off.office_name, user_id: b.user_id, email: b.email, type: 'escalation' });
            }
        }

        for (const t of targets) {
            const [ins] = await db.execute(
                'INSERT IGNORE INTO report_reminders (office_id, period_id, reminder_type, sent_to_user_id) VALUES (?, ?, ?, ?)',
                [t.office_id, period.id, t.type, t.user_id]
            );
            if (!ins.affectedRows) continue;
            created[t.type] += 1;
            if (deliver && t.email) {
                const ok = await sendMail({
                    to: t.email,
                    subject: SUBJECT[t.type](period.label, t.office_name),
                    text: `Office: ${t.office_name}\nPeriod: ${period.label}\nDeadline: ${due.toISOString()} (UTC)\n\nSign in to the OYF portal to complete or submit the report. This message contains no report content.`,
                });
                if (ok) created.emailed += 1;
            }
        }
    }
    return created;
}

let started = false;
/** Checks hourly; runs the daily jobs once per day at REMINDER_HOUR_ADDIS (Africa/Addis_Ababa). Use a single server instance. */
export function startJobs() {
    if (started || !env.runJobs) return;
    started = true;
    let lastRun = '';
    const tick = async () => {
        const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Addis_Ababa', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false }).formatToParts(new Date());
        const get = (t) => parts.find((p) => p.type === t).value;
        const day = `${get('year')}-${get('month')}-${get('day')}`;
        if (Number(get('hour')) % 24 !== env.REMINDER_HOUR_ADDIS || lastRun === day) return;
        lastRun = day;
        try {
            logger.info({ reminders: await runReminders(), cleanup: await cleanupExpired() }, 'Daily jobs finished');
        } catch (err) {
            logger.error({ err }, 'Daily jobs failed');
        }
    };
    setInterval(tick, 60 * 60 * 1000).unref();
    tick();
}
