#!/bin/sh
set -eu

repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$repo"
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
bundle="$repo/dist/amazon-account-mcp.mcpb"

npm run typecheck
./node_modules/.bin/tsc --noEmit false --rewriteRelativeImportExtensions \
  --rootDir src --outDir "$stage/server" --project packaging/tsconfig.json

cp package.json package-lock.json "$stage/"
cp -R assets "$stage/"
cp assets/icon.png "$stage/icon.png"
node --input-type=module - "$stage" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const stage = process.argv[2];
const pkg = JSON.parse(readFileSync('package.json'));
const manifest = JSON.parse(readFileSync('packaging/claude-manifest.json'));
manifest.version = pkg.version;
writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
JS

(cd "$stage" && npm ci --omit=dev --ignore-scripts --no-bin-links)
mkdir -p "$(dirname "$bundle")"
npm exec --yes --package=@anthropic-ai/mcpb@2.1.2 -- mcpb validate "$stage/manifest.json"
npm exec --yes --package=@anthropic-ai/mcpb@2.1.2 -- mcpb pack "$stage" "$bundle"
