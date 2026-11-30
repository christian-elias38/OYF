import { badRequest } from './errors.js';

/**
 * Validates that region -> zone/city_admin -> woreda -> kebele exist, are approved,
 * and form a valid parent-child chain.
 */
export async function validateLocationHierarchy(
  conn,
  { regionId = null, zoneCityId, woredaId = null, kebeleId = null },
  { requireApproved = true } = {}
) {
  const ids = [regionId, zoneCityId, woredaId, kebeleId].filter((id) => id != null);
  if (!ids.length) return {};

  const [rows] = await conn.query(
    'SELECT id, parent_id, level, status FROM locations WHERE id IN (?)',
    [ids]
  );
  const byId = new Map(rows.map((r) => [Number(r.id), r]));

  const check = (id, expectedLevels, expectedParentId) => {
    const row = byId.get(Number(id));
    if (!row) {
      throw badRequest('INVALID_LOCATION', `Location ${id} not found`);
    }
    if (requireApproved && row.status !== 'approved') {
      throw badRequest('LOCATION_NOT_APPROVED', `Location ${id} is not approved`);
    }
    if (!expectedLevels.includes(row.level)) {
      throw badRequest('INVALID_LOCATION_LEVEL', `Location ${id} must have level ${expectedLevels.join(' or ')}`);
    }
    if (expectedParentId != null && Number(row.parent_id) !== Number(expectedParentId)) {
      throw badRequest('LOCATION_HIERARCHY_MISMATCH', `Location ${id} does not belong to parent ${expectedParentId}`);
    }
    return row;
  };

  if (regionId != null) check(regionId, ['region'], null);
  if (zoneCityId != null) check(zoneCityId, ['zone', 'city_admin'], regionId);
  if (woredaId != null) check(woredaId, ['woreda'], zoneCityId);
  if (kebeleId != null) check(kebeleId, ['kebele'], woredaId);

  return byId;
}
