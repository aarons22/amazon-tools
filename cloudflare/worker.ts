import { DurableObject } from 'cloudflare:workers';
import { accessVerifier } from '../src/access.ts';
import { setupScript } from '../src/remote-setup-client.ts';

interface Env {
  AMAZON_HOST: string;
  ACCESS_TEAM: string;
  MCP_AUDIENCE: string;
  SETUP_AUDIENCE: string;
  AMAZON_CONTAINER: DurableObjectNamespace<AmazonContainer>;
}

const port = 4318;
const restartPath = '/setup/pilot/restart';
const pilotPath = '/setup/pilot';
let verifiers: {
  key: string;
  setup: ReturnType<typeof accessVerifier>;
  mcp: ReturnType<typeof accessVerifier>;
} | undefined;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { hostname, pathname, origin } = new URL(request.url);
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
    const container = env.AMAZON_CONTAINER.getByName('pilot-frame-v7');
    if (pathname === pilotPath && request.method === 'GET') {
      return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Amazon MCP persistence test</title>
        <h1>Test Cloudflare profile persistence</h1>
        <p>Finish signing in on <a href="/setup">Amazon setup</a> and verify an order read before replacing the container.</p>
        <form method="post" action="${restartPath}">
        <label><input type="checkbox" name="confirmed" required> Snapshot the current pilot profile and replace the container.</label>
        <button>Snapshot and restart</button></form></html>`, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
        },
      });
    }
    if (pathname === restartPath) {
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (request.headers.get('Origin') !== origin ||
        !request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded') ||
        await request.text() !== 'confirmed=on') {
        return new Response('Confirmation required', { status: 403 });
      }
      return container.restartFromSnapshot();
    }
    return container.fetch(request);
  },
} satisfies ExportedHandler<Env>;

export class AmazonContainer extends DurableObject<Env> {
  private starting?: Promise<void>;
  private replacing = false;
  private ready = false;
  private active = 0;

  async fetch(request: Request): Promise<Response> {
    if (this.replacing) return new Response('Pilot restart in progress', { status: 503 });
    this.active++;
    try {
      await this.ensureRunning();
      const url = new URL(request.url);
      url.protocol = 'http:';
      const forwarded = new Request(url, request);
      forwarded.headers.set('Host', this.env.AMAZON_HOST);
      const response = await this.ctx.container!.getTcpPort(port).fetch(forwarded);
      const events = response.headers.get('X-Pilot-Events');
      if (events) {
        console.info('Pilot setup events', events);
        const stripped = new Response(response.body, response);
        stripped.headers.delete('X-Pilot-Events');
        return stripped;
      }
      if (response.status >= 400 && response.status !== 409 &&
          (url.pathname === '/setup/input' || (url.pathname === '/setup/frame' && response.status !== 429))) {
        console.warn('Pilot setup relay HTTP status', url.pathname, response.status);
      }
      return response;
    } catch {
      console.error('Pilot request failed before receiving a container response');
      return new Response('Pilot container temporarily unavailable', { status: 503 });
    } finally {
      this.active--;
    }
  }

  async restartFromSnapshot(): Promise<Response> {
    if (this.replacing || this.active > 0) return new Response('Wait for active requests to finish and try again.', { status: 409 });
    this.replacing = true;
    try {
      const container = this.ctx.container!;
      if (!container.running) return new Response('The pilot container is stopped. Finish setup first.', { status: 409 });
      const readiness = await container.getTcpPort(port).fetch('http://container/internal/checkpoint');
      if (readiness.status !== 204) return new Response('Finish enrollment and try again.', { status: 409 });
      const snapshot = await container.snapshotContainer({ name: 'amazon-mcp-pilot' });
      await this.ctx.storage.put('pilot-snapshot', snapshot);
      this.ready = false;
      await container.destroy();
      await this.ensureRunning();
      return new Response('Container replaced. Ask Claude for your recent orders again before signing in.', {
        headers: { 'Cache-Control': 'no-store' },
      });
    } finally {
      this.replacing = false;
    }
  }

  private async ensureRunning() {
    if (this.ready && this.ctx.container!.running) return;
    this.starting ??= this.startAndWait().finally(() => { this.starting = undefined; });
    await this.starting;
  }

  private async startAndWait() {
    const container = this.ctx.container!;
    if (!container.running) {
      const snapshot = await this.ctx.storage.get<ContainerSnapshot>('pilot-snapshot');
      container.start({
        ...(snapshot ? { containerSnapshot: snapshot } : { image: container.images.base }),
        instance: 'standard-2',
        enableInternet: true,
        env: {
          AMAZON_MCP_MODE: 'us',
          AMAZON_MCP_HTTP_HOST: '0.0.0.0',
          AMAZON_MCP_PROFILE_ROOT: '/var/lib/amazon-mcp',
          AMAZON_MCP_SETUP_ORIGIN: 'https://' + this.env.AMAZON_HOST,
          AMAZON_MCP_ACCESS_TEAM_DOMAIN: this.env.ACCESS_TEAM,
          AMAZON_MCP_ACCESS_AUD: this.env.MCP_AUDIENCE,
          AMAZON_MCP_SETUP_ACCESS_AUD: this.env.SETUP_AUDIENCE,
          AMAZON_MCP_PILOT: '1',
          PLAYWRIGHT_BROWSERS_PATH: '/opt/playwright',
        },
      });
    }
    await container.setInactivityTimeout(15 * 60_000);
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        const response = await container.getTcpPort(port).fetch('http://container/internal/health', {
          signal: AbortSignal.timeout(1_000),
        });
        await response.body?.cancel();
        if (response.ok) {
          // A test checkpoint is single-use. A later restart must not revive a removed account.
          await this.ctx.storage.delete('pilot-snapshot');
          this.ready = true;
          return;
        }
      } catch {
        // Wait for the listener, without retrying a user's request.
      }
      await scheduler.wait(250);
    }
    throw new Error('Pilot container did not become ready');
  }
}
