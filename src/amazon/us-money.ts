import { ReadError } from '../profile.ts';

const months = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

// Signed integer cents from Amazon's displayed USD strings such as "$1,234.05", "-$2.99" or "+$9.69".
export function usdMinor(value: string) {
  const match = /^([+-])?\$(\d+|\d{1,3}(?:,\d{3})+)\.(\d{2})$/.exec(value.replace(/\s+/g, ''));
  if (!match) throw new ReadError('unexpected_layout');
  const minor = Number(match[2].replaceAll(',', '') + match[3]);
  if (!Number.isSafeInteger(minor)) throw new ReadError('unexpected_layout');
  return match[1] === '-' && minor ? -minor : minor;
}

// ISO date from "November 22, 2026" or "Nov 22, 2026".
export function displayedDate(value: string) {
  const match = /^([A-Za-z]+) (\d{1,2}), (\d{4})$/.exec(value.trim());
  const month = match ? months.findIndex(name => name === match[1] || name.slice(0, 3) === match[1]) + 1 : 0;
  if (!match || !month) throw new ReadError('unexpected_layout');
  const iso = match[3] + '-' + String(month).padStart(2, '0') + '-' + match[2].padStart(2, '0');
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== iso) throw new ReadError('unexpected_layout');
  return iso;
}
