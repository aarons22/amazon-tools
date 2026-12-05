import { enroll, ReadError } from './profile.ts';

const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => controller.abort());
}

try {
  await enroll(process.argv[2] ?? '', controller.signal, {
    onLoginReady: async () => {
      console.error('Choose a synthetic account in Chrome. Setup finishes after verification.');
    },
  });
  console.error('Fixture account verified.');
} catch (error) {
  console.error(controller.signal.aborted ? 'setup_cancelled' : error instanceof ReadError ? error.message : 'setup_failed');
  process.exitCode = 1;
}
