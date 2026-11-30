// Imports OYF-approved locations from a JSON or CSV file.
// Usage:
//   node scripts/import-locations.js data/locations.sample.json
//   node scripts/import-locations.js path/to/oyf-locations.csv
import fs from 'node:fs/promises';
import path from 'node:path';
import { pool } from '../src/config/db.js';
import { importLocationsList } from '../src/modules/locations/locations.service.js';

const fileArg = process.argv[2];
if (!fileArg) {
  console.error('Usage: node scripts/import-locations.js <file.json|file.csv>');
  process.exit(1);
}

function parseCsv(text) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];
  const parseLine = (line) => {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };
  const headers = parseLine(lines[0]);
  return lines.slice(1).map((line) => {
    const cols = parseLine(line);
    const row = {};
    headers.forEach((h, idx) => {
      row[h] = cols[idx] === '' ? null : cols[idx];
    });
    return row;
  });
}

try {
  const absPath = path.resolve(fileArg);
  const raw = await fs.readFile(absPath, 'utf8');
  const items = absPath.toLowerCase().endsWith('.csv') ? parseCsv(raw) : JSON.parse(raw);
  if (!Array.isArray(items) || !items.length) {
    throw new Error('Input file must contain a non-empty array/rows of locations');
  }
  const result = await importLocationsList(items);
  console.log(`Locations import finished: ${result.total} processed (${result.inserted} inserted, ${result.updated} updated).`);
} catch (err) {
  console.error('Locations import failed:', err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
