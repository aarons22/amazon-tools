import { bindings, defineConfig, defineContainer, exports } from 'cf/config';
import * as entrypoint from './cloudflare/worker.ts' with { type: 'cf-worker' };

const name = 'amazon-mcp';
const host = 'amazon-mcp.aaronsapp.dev';
const container = defineContainer({
  name,
  schedulingPolicy: 'durable-object',
  observability: { enabled: true, logs: { enabled: true } },
  images: { base: { dockerfile: './Dockerfile' } },
});

export default defineConfig({
  worker: {
    name,
    entrypoint,
    compatibilityDate: '2026-12-21',
    compatibilityFlags: ['nodejs_compat'],
    workersDev: false,
    observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
    previewUrls: false,
    domains: [host],
    env: {
      AMAZON_HOST: bindings.text(host),
      ACCESS_TEAM: bindings.text('aaronsapp.cloudflareaccess.com'),
      MCP_AUDIENCE: bindings.text(process.env.AMAZON_MCP_ACCESS_AUD ?? ''),
      SETUP_AUDIENCE: bindings.text(process.env.AMAZON_MCP_SETUP_ACCESS_AUD ?? ''),
      AMAZON_CONTAINER: bindings.durableObject({ worker: name, exportName: 'AmazonContainer' }),
      PROFILE_BACKUPS: bindings.r2({ name: 'amazon-mcp-profiles' }),
      PROFILE_BACKUP_KEY: bindings.secret(),
    },
    exports: {
      AmazonContainer: exports.durableObject({ storage: 'sqlite', container }),
    },
  },
  containers: [container],
});
