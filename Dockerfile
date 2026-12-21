FROM node:24-bookworm-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright \
    AMAZON_MCP_MODE=us \
    AMAZON_MCP_PROFILE_ROOT=/var/lib/amazon-mcp \
    AMAZON_MCP_HTTP_HOST=0.0.0.0

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && ./node_modules/.bin/playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o node -g node /var/lib/amazon-mcp

COPY src ./src
COPY assets ./assets

USER node
EXPOSE 4318
CMD ["node", "src/server.ts", "--http"]
