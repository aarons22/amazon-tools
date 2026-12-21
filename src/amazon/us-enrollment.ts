import { join } from 'node:path';
import { saveAccount } from '../profile.ts';
import { usRoot } from './us-session.ts';

export async function chromeEmailHint(profileDirectory: string) {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(profileDirectory, 'Default', 'Web Data'), { readOnly: true });
    try {
      const emails = new Set<string>();
      for (const { value } of db.prepare(
        "SELECT value FROM autofill WHERE lower(name) IN ('email', 'ap_email') AND instr(value, '@') > 1",
      ).iterate()) {
        if (typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
          emails.add(value);
          if (emails.size > 1) return undefined;
        }
      }
      return emails.values().next().value;
    } finally {
      db.close();
    }
  } catch {
    // Form history is optional and may be unavailable or use a different schema.
    return undefined;
  }
}

export async function saveUsEnrollment(
  alias: string, identity: string, signal: AbortSignal, closeChrome: () => Promise<void>,
) {
  await closeChrome();
  const emailHint = await chromeEmailHint(join(usRoot, alias));
  signal.throwIfAborted();
  await saveAccount(alias, identity, usRoot, emailHint);
}
