import { createInterface } from 'node:readline/promises';
import { enroll, ReadError } from './profile.ts';

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => controller.abort());
}
const terminal = createInterface({ input: process.stdin, output: process.stderr });
try {
  await enroll(process.argv[2] ?? '', async () => {
    await terminal.question('Choose a synthetic account in Chrome, then press Enter. ', { signal: controller.signal });
  }, controller.signal);
  console.error('Fixture account enrolled.');
} catch (error) {
  console.error(error instanceof ReadError ? error.message : 'setup_failed');
  process.exitCode = 1;
} finally {
  terminal.close();
}
