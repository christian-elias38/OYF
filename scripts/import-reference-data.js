// Loads OYF-approved reference data from a JSON file (see data/reference-data.template.json).
//   npm run import:reference -- data/reference-data.json
// Safe to re-run. Published notices are never overwritten (publish a new version instead).
import fs from 'node:fs/promises';
import { pool } from '../src/config/db.js';

const file = process.argv[2];
if (!file) { console.error('Usage: npm run import:reference -- <file.json>'); process.exit(1); }

const data = JSON.parse(await fs.readFile(file, 'utf8'));
const real = (arr) => (arr ?? []).filter((x) => !x._example);
const LANGS = ['om', 'en', 'am'];
const out = { notices: 0, noticesSkippedPublished: 0, seasons: 0, indicators: 0 };

const conn = await pool.getConnection();
try {
    await conn.beginTransaction();

    for (const n of real(data.notices)) {
        if (!LANGS.includes(n.language) || !n.code || !n.version || !n.body) throw new Error(`Invalid notice: ${JSON.stringify(n).slice(0, 80)}`);
        const [[ex]] = await conn.query('SELECT id, published_at FROM notice_versions WHERE notice_code = ? AND version = ? AND language = ?', [n.code, n.version, n.language]);
        if (ex?.published_at) { out.noticesSkippedPublished += 1; continue; }
        if (ex) await conn.execute('UPDATE notice_versions SET body = ?, published_at = ? WHERE id = ?', [n.body, n.approved ? new Date() : null, ex.id]);
        else await conn.execute('INSERT INTO notice_versions (notice_code, version, language, body, published_at) VALUES (?, ?, ?, ?, ?)', [n.code, n.version, n.language, n.body, n.approved ? new Date() : null]);
        out.notices += 1;
    }

    for (const s of real(data.volunteerSeasons)) {
        if (!['summer', 'winter'].includes(s.season) || !s.year || !s.startsOn || !s.endsOn) throw new Error(`Invalid season: ${JSON.stringify(s)}`);
        if (s.endsOn < s.startsOn) throw new Error(`Season ends before it starts: ${s.season} ${s.year}`);
        await conn.execute(
            `INSERT INTO volunteer_seasons (season, year, local_name_om, local_name_en, local_name_am, starts_on, ends_on) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE local_name_om = VALUES(local_name_om), local_name_en = VALUES(local_name_en), local_name_am = VALUES(local_name_am), starts_on = VALUES(starts_on), ends_on = VALUES(ends_on)`,
            [s.season, s.year, s.localNameOm || null, s.localNameEn || null, s.localNameAm || null, s.startsOn, s.endsOn]
        );
        out.seasons += 1;
    }

    for (const i of real(data.indicators)) {
        if (!i.code || !i.nameEn || !i.countBasis) throw new Error(`Invalid indicator: ${JSON.stringify(i)}`);
        await conn.execute(
            `INSERT INTO indicators (code, name_en, name_om, name_am, unit, count_basis, aggregation, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft')
       ON DUPLICATE KEY UPDATE name_en = IF(status = 'draft', VALUES(name_en), name_en), name_om = IF(status = 'draft', VALUES(name_om), name_om), name_am = IF(status = 'draft', VALUES(name_am), name_am)`,
            [i.code, i.nameEn, i.nameOm || null, i.nameAm || null, i.unit || null, i.countBasis, i.aggregation || 'sum']
        );
        out.indicators += 1;
    }

    await conn.commit();
    console.log('Imported:', out);
} catch (err) {
    await conn.rollback();
    console.error('Import failed (nothing was changed):', err.message);
    process.exitCode = 1;
} finally {
    conn.release();
    await pool.end();
}
