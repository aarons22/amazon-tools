import { bindings, defineConfig, defineContainer, exports } from 'cf/config';
import * as entrypoint from './cloudflare/worker.ts' with { type: 'cf-worker' };

const name = 'amazon-mcp-hosting-pilot';
const pilot = defineContainer({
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
    domains: ['amazon-mcp-preview.aaronsapp.dev'],
    env: {
      AMAZON_HOST: bindings.text('amazon-mcp-preview.aaronsapp.dev'),
      ACCESS_TEAM: bindings.text('aaronsapp.cloudflareaccess.com'),
      MCP_AUDIENCE: bindings.text(process.env.AMAZON_PILOT_MCP_AUD ?? ''),
      SETUP_AUDIENCE: bindings.text(process.env.AMAZON_PILOT_SETUP_AUD ?? ''),
      AMAZON_CONTAINER: bindings.durableObject({ worker: name, exportName: 'AmazonContainer' }),
    },
    exports: {
      AmazonContainer: exports.durableObject({ storage: 'sqlite', container: pilot }),
    },
  },
  containers: [pilot],
});
