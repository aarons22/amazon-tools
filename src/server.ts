import { startHttp } from './http.ts';
import { createServer, live } from './mcp.ts';

try {
  if (!live) throw new Error('invalid_mode');
  await startHttp(createServer);
} catch {
  console.error('server_start_failed');
  process.exitCode = 1;
}
