import { DurableObject } from 'cloudflare:workers';
import { accessVerifier } from '../src/access.ts';
import { setupScript } from '../src/remote-setup-client.ts';

interface Env {
  AMAZON_HOST: string;
  ACCESS_TEAM: string;
  MCP_AUDIENCE: string;
  SETUP_AUDIENCE: string;
  AMAZON_CONTAINER: DurableObjectNamespace<AmazonContainer>;
  PROFILE_BACKUPS: R2Bucket;
  PROFILE_BACKUP_KEY: string;
}

const port = 4318;
const profileRoot = '/var/lib/amazon-mcp';
const backupKey = 'profiles/v1.tar.gz.aesgcm';
// Back up shortly after activity stops, so a removed account or a fresh sign-in is saved
// well before the container's 15-minute idle stop.
const backupDelay = 20_000;
const maxBackupBytes = 64 * 1024 * 1024;
// Chromium regenerates these on demand. Leaving them out keeps backups small.
const cacheDirectories = ['Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache', 'GraphiteDawnCache',
  'DawnGraphiteCache', 'DawnWebGPUCache', 'CacheStorage', 'ScriptCache', 'component_crx_cache'];

let verifiers: {
  key: string;
  setup: ReturnType<typeof accessVerifier>;
  mcp: ReturnType<typeof accessVerifier>;
} | undefined;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { hostname, pathname } = new URL(request.url);
    if (hostname !== env.AMAZON_HOST) return new Response('Not found', { status: 404 });
    const setup = pathname === '/setup' || pathname.startsWith('/setup/');
    if (!setup && pathname !== '/mcp') return new Response('Not found', { status: 404 });

    // Cloudflare handles the edge challenge and OAuth metadata. Verify the assertion before starting compute.
    const key = JSON.stringify([env.ACCESS_TEAM, env.SETUP_AUDIENCE, env.MCP_AUDIENCE]);
    if (verifiers?.key !== key) {
      verifiers = {
        key,
        setup: accessVerifier({ teamDomain: env.ACCESS_TEAM, audience: env.SETUP_AUDIENCE }),
        mcp: accessVerifier({ teamDomain: env.ACCESS_TEAM, audience: env.MCP_AUDIENCE }),
      };
    }
    const assertion = request.headers.get('Cf-Access-Jwt-Assertion') ?? undefined;
    if (!await (setup ? verifiers.setup : verifiers.mcp)(assertion)) {
      return new Response('Cloudflare Access sign-in required', { status: 401 });
    }
    if (pathname === '/setup/setup.js' && request.method === 'GET') {
      return new Response(setupScript, {
        headers: {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    return env.AMAZON_CONTAINER.getByName('amazon-mcp').fetch(request);
  },
} satisfies ExportedHandler<Env>;

export class AmazonContainer extends DurableObject<Env> {
  private starting?: Promise<void>;
  private backingUp?: Promise<void>;
  private ready = false;
  private active = 0;

  async fetch(request: Request): Promise<Response> {
    await this.backingUp;
    this.active++;
    try {
      await this.ensureRunning();
      const url = new URL(request.url);
      url.protocol = 'http:';
      const forwarded = new Request(url, request);
      forwarded.headers.set('Host', this.env.AMAZON_HOST);
      return await this.ctx.container!.getTcpPort(port).fetch(forwarded);
    } catch {
      console.error('Amazon MCP request failed before receiving a container response');
      return new Response('Amazon MCP container temporarily unavailable', { status: 503 });
    } finally {
      this.active--;
      await this.ctx.storage.put('dirty', true);
      await this.ctx.storage.setAlarm(Date.now() + backupDelay);
    }
  }

  async alarm() {
    const container = this.ctx.container!;
    if (!await this.ctx.storage.get<boolean>('dirty') || !container.running || !this.ready) return;
    if (this.active > 0 || !await this.idle()) {
      await this.ctx.storage.setAlarm(Date.now() + backupDelay);
      return;
    }
    this.backingUp ??= this.backup().finally(() => { this.backingUp = undefined; });
    await this.backingUp;
  }

  private async idle() {
    const response = await this.ctx.container!.getTcpPort(port).fetch('http://container/internal/idle');
    await response.body?.cancel();
    return response.status === 204;
  }

  private async backup() {
    // A failed restore leaves the container without the saved profiles. Never back that state up.
    if (await this.ctx.storage.get<boolean>('restoreFailed')) {
      console.error('Skipping profile backup because the last restore failed');
      return;
    }
    const excludes = cacheDirectories.map(name => '--exclude=' + name);
    const tar = await this.ctx.container!.exec(['tar', '-czf', '-', ...excludes, '-C', profileRoot, '.'], { stderr: 'ignore' });
    const archive = await readLimited(tar.stdout!, maxBackupBytes);
    const exitCode = await tar.exitCode;
    if (!archive || exitCode !== 0) {
      console.error('Profile backup failed', archive ? 'tar exit ' + exitCode : 'archive too large');
      await this.ctx.storage.setAlarm(Date.now() + backupDelay);
      return;
    }
    await this.env.PROFILE_BACKUPS.put(backupKey, await encrypt(this.env.PROFILE_BACKUP_KEY, archive), {
      customMetadata: { format: 'tar.gz+aes-256-gcm', createdAt: new Date().toISOString() },
    });
    await this.ctx.storage.put('dirty', false);
  }

  private async restore() {
    const stored = await this.env.PROFILE_BACKUPS.get(backupKey);
    if (!stored) return;
    try {
      const archive = await decrypt(this.env.PROFILE_BACKUP_KEY, new Uint8Array(await stored.arrayBuffer()));
      const tar = await this.ctx.container!.exec(['tar', '-xzf', '-', '-C', profileRoot], {
        stdin: new Response(archive).body!, stdout: 'ignore', stderr: 'ignore',
      });
      if (await tar.exitCode !== 0) throw new Error('tar extraction failed');
      await this.ctx.storage.delete('restoreFailed');
    } catch (error) {
      await this.ctx.storage.put('restoreFailed', true);
      console.error('Profile restore failed', error instanceof Error ? error.message : typeof error);
    }
  }

  private async ensureRunning() {
    if (this.ready && this.ctx.container!.running) return;
    this.starting ??= this.startAndWait().finally(() => { this.starting = undefined; });
    await this.starting;
  }

  private async startAndWait() {
    this.ready = false;
    const container = this.ctx.container!;
    if (container.running && await this.ctx.storage.get<string>('image') !== container.images.base) {
      await this.replaceOutdated();
    }
    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: 'standard-2',
        enableInternet: true,
        env: {
          AMAZON_MCP_MODE: 'us',
          AMAZON_MCP_CONTAINER: '1',
          AMAZON_MCP_HTTP_HOST: '0.0.0.0',
          AMAZON_MCP_PROFILE_ROOT: profileRoot,
          AMAZON_MCP_SETUP_ORIGIN: 'https://' + this.env.AMAZON_HOST,
          AMAZON_MCP_ACCESS_TEAM_DOMAIN: this.env.ACCESS_TEAM,
          AMAZON_MCP_ACCESS_AUD: this.env.MCP_AUDIENCE,
          AMAZON_MCP_SETUP_ACCESS_AUD: this.env.SETUP_AUDIENCE,
          PLAYWRIGHT_BROWSERS_PATH: '/opt/playwright',
        },
      });
      await this.ctx.storage.put('image', container.images.base);
      await this.waitForHealth();
      await this.restore();
    } else {
      await this.waitForHealth();
    }
    await container.setInactivityTimeout(15 * 60_000);
    this.ready = true;
  }

  // A deploy builds a new image, but a running container keeps the old one until it idles out.
  // Back up its profiles and stop it so the next start uses the deployed image. Keep it running
  // while a sign-in is in progress or if the backup did not complete, so nothing is lost.
  private async replaceOutdated() {
    const container = this.ctx.container!;
    await this.waitForHealth();
    if (!await this.idle()) return;
    if (await this.ctx.storage.get<boolean>('dirty')) {
      await this.backup();
      if (await this.ctx.storage.get<boolean>('dirty')) return;
    }
    const stopped = container.monitor().catch(() => {});
    await container.destroy();
    await stopped;
  }

  private async waitForHealth() {
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        const response = await this.ctx.container!.getTcpPort(port).fetch('http://container/internal/health', {
          signal: AbortSignal.timeout(1_000),
        });
        await response.body?.cancel();
        if (response.ok) return;
      } catch {
        // Wait for the listener, without retrying a user's request.
      }
      await scheduler.wait(250);
    }
    throw new Error('Amazon MCP container did not become ready');
  }
}

async function readLimited(stream: ReadableStream<Uint8Array>, limit: number) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) {
      await stream.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(chunk);
  }
  const archive = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    archive.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return archive;
}

async function backupCipher(secret: string) {
  const raw = Uint8Array.from(atob(secret), character => character.charCodeAt(0));
  if (raw.byteLength !== 32) throw new Error('PROFILE_BACKUP_KEY must be 32 bytes, base64-encoded');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encrypt(secret: string, data: Uint8Array) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await backupCipher(secret), data));
  const output = new Uint8Array(iv.byteLength + sealed.byteLength);
  output.set(iv);
  output.set(sealed, iv.byteLength);
  return output;
}

async function decrypt(secret: string, data: Uint8Array) {
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: data.subarray(0, 12) }, await backupCipher(secret), data.subarray(12)));
}
