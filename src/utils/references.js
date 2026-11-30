/**
 * Atomic reference number generator using the `reference_counters` table.
 * Example: OYF-YTH-2026-000001
 */
export async function nextReference(conn, prefix, year = new Date().getUTCFullYear()) {
  await conn.execute(
    `INSERT INTO reference_counters (prefix, year, last_number)
     VALUES (?, ?, LAST_INSERT_ID(1))
     ON DUPLICATE KEY UPDATE last_number = LAST_INSERT_ID(last_number + 1)`,
    [prefix, year]
  );
  const [rows] = await conn.query('SELECT LAST_INSERT_ID() AS seq');
  const seq = Number(rows[0].seq);
  return `${prefix}-${year}-${String(seq).padStart(6, '0')}`;
}
