import { pool, withTransaction } from '../../config/db.js';
import { badRequest, notFound } from '../../utils/errors.js';

const LEVEL_ORDER = ['region', 'zone', 'city_admin', 'woreda', 'kebele'];
const ALLOWED_PARENTS = {
  region: [],
  zone: ['region'],
  city_admin: ['region'],
  woreda: ['zone', 'city_admin'],
  kebele: ['woreda'],
};

/**
 * Bulk upserts locations in topological level order so parent_code resolves cleanly.
 */
export async function importLocationsList(items) {
  const sorted = [...items].sort((a, b) => LEVEL_ORDER.indexOf(a.level) - LEVEL_ORDER.indexOf(b.level));

  return withTransaction(async (conn) => {
    const [existingRows] = await conn.query('SELECT id, code, level FROM locations');
    const byCode = new Map(existingRows.map((r) => [r.code, { id: Number(r.id), level: r.level }]));

    let inserted = 0;
    let updated = 0;

    for (const item of sorted) {
      let parentId = null;
      if (item.parent_code) {
        const parent = byCode.get(item.parent_code);
        if (!parent) {
          throw badRequest('UNKNOWN_PARENT_CODE', `Unknown parent_code "${item.parent_code}" for "${item.code}"`);
        }
        if (!ALLOWED_PARENTS[item.level].includes(parent.level)) {
          throw badRequest(
            'INVALID_LOCATION_HIERARCHY',
            `Level ${item.level} (${item.code}) cannot have parent level ${parent.level}`
          );
        }
        parentId = parent.id;
      } else if (item.level !== 'region') {
        throw badRequest('MISSING_PARENT_CODE', `Non-region location "${item.code}" requires parent_code`);
      }

      const status = item.status || 'approved';
      const existing = byCode.get(item.code);
      if (existing) {
        await conn.execute(
          `UPDATE locations
           SET parent_id = ?, level = ?, name_om = ?, name_en = ?, name_am = ?, status = ?
           WHERE id = ?`,
          [parentId, item.level, item.name_om ?? null, item.name_en, item.name_am ?? null, status, existing.id]
        );
        byCode.set(item.code, { id: existing.id, level: item.level });
        updated += 1;
      } else {
        const [res] = await conn.execute(
          `INSERT INTO locations (parent_id, level, code, name_om, name_en, name_am, status)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [parentId, item.level, item.code, item.name_om ?? null, item.name_en, item.name_am ?? null, status]
        );
        byCode.set(item.code, { id: Number(res.insertId), level: item.level });
        inserted += 1;
      }
    }

    return { total: sorted.length, inserted, updated };
  });
}

export async function getLocationOrFail(id) {
  const [rows] = await pool.query('SELECT * FROM locations WHERE id = ?', [id]);
  if (!rows.length) throw notFound('Location not found');
  return rows[0];
}
