#!/bin/sh
# Run the Cloudflare container's remote Amazon sign-in locally for debugging.
# The profile lives only inside the throwaway container and is discarded on exit.
set -eu
cd "$(dirname "$0")/.."
docker build --platform linux/amd64 -t amazon-mcp-debug .
echo 'Open the printed http://127.0.0.1:4318/#… link in a browser on this Mac. Press Ctrl-C to stop.' >&2
exec docker run --rm -it --platform linux/amd64 \
  -p 127.0.0.1:4318:4318 \
  -e AMAZON_MCP_REMOTE_SETUP_BIND=container \
  -e AMAZON_MCP_PROFILE_ROOT=/tmp/amazon-mcp-debug \
  amazon-mcp-debug node src/setup-us.ts debug --remote
