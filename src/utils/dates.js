import { badRequest } from './errors.js';

// Ethiopian Amete Mihret epoch in Julian Day Number
const JD_ETHIOPIAN_EPOCH = 1723856;

export function isEthiopianLeapYear(year) {
  return year % 4 === 3;
}

export function ethiopianToJdn(year, month, day) {
  return JD_ETHIOPIAN_EPOCH + 365 + 365 * (year - 1) + Math.floor(year / 4) + 30 * month + day - 31;
}

export function jdnToGregorian(jdn) {
  const a = jdn + 32044;
  const b = Math.floor((4 * a + 3) / 146097);
  const c = a - Math.floor((146097 * b) / 4);
  const d = Math.floor((4 * c + 3) / 1461);
  const e = c - Math.floor((1461 * d) / 4);
  const m = Math.floor((5 * e + 2) / 153);
  const day = e - Math.floor((153 * m + 2) / 5) + 1;
  const month = m + 3 - 12 * Math.floor(m / 10);
  const year = 100 * b + d - 4800 + Math.floor(m / 10);
  return { year, month, day };
}

export function gregorianToJdn(year, month, day) {
  const a = Math.floor((14 - month) / 12);
  const y = year + 4800 - a;
  const m = month + 12 * a - 3;
  return day + Math.floor((153 * m + 2) / 5) + 365 * y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) - 32045;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function pad4(n) {
  return String(n).padStart(4, '0');
}

export function formatIsoDate({ year, month, day }) {
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

function parseYmd(dateStr) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (!match) return null;
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  };
}

export function validateGregorianDate(dateStr) {
  const parts = parseYmd(dateStr);
  if (!parts) return null;
  const { year, month, day } = parts;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() + 1 !== month || d.getUTCDate() !== day) return null;
  return formatIsoDate(parts);
}

export function ethiopianToGregorian(dateStr) {
  const parts = parseYmd(dateStr);
  if (!parts) return null;
  const { year, month, day } = parts;
  if (year < 1800 || year > 2200) return null;
  if (month < 1 || month > 13 || day < 1) return null;
  if (month <= 12 && day > 30) return null;
  if (month === 13) {
    const maxPagume = isEthiopianLeapYear(year) ? 6 : 5;
    if (day > maxPagume) return null;
  }
  const jdn = ethiopianToJdn(year, month, day);
  return formatIsoDate(jdnToGregorian(jdn));
}

export function calculateAgeYears(gregorianIso, refDate = new Date()) {
  const [y, m, d] = gregorianIso.split('-').map(Number);
  const ry = refDate.getUTCFullYear();
  const rm = refDate.getUTCMonth() + 1;
  const rd = refDate.getUTCDate();
  let age = ry - y;
  if (rm < m || (rm === m && rd < d)) age -= 1;
  return age;
}

/**
 * Converts user-entered date + calendar ('ethiopian' | 'gregorian') to Gregorian YYYY-MM-DD,
 * keeping the exact entered string and computing age.
 */
export function normalizeCalendarDate(dateEntered, calendar, fieldName = 'birth_date') {
  const trimmed = String(dateEntered || '').trim();
  const gregorian = calendar === 'ethiopian' ? ethiopianToGregorian(trimmed) : validateGregorianDate(trimmed);
  if (!gregorian) {
    throw badRequest('INVALID_DATE', `Invalid ${calendar} date for ${fieldName}: ${trimmed}`, {
      field: fieldName,
      calendar,
    });
  }
  return {
    gregorian,
    calendar,
    entered: trimmed,
    age: calculateAgeYears(gregorian),
  };
}

export function normalizeCompletionYear(yearEntered, calendar) {
  const trimmed = String(yearEntered || '').trim();
  if (!/^\d{4}$/.test(trimmed)) {
    throw badRequest('INVALID_YEAR', 'Completion year must be a 4-digit year');
  }
  const num = Number(trimmed);
  const gregorianYear = calendar === 'ethiopian' ? num + 8 : num;
  if (gregorianYear < 1950 || gregorianYear > 2100) {
    throw badRequest('INVALID_YEAR', 'Completion year is out of valid range');
  }
  return {
    entered: trimmed,
    calendar,
    gregorianYear,
  };
}
