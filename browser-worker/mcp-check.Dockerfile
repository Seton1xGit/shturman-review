FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app/browser-worker
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/ms-playwright AD_SPENDING_ENABLED=false
COPY browser-worker/package.json browser-worker/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && node node_modules/playwright/cli.js install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* /root/.npm
RUN groupadd --gid 10001 browser \
    && useradd --uid 10001 --gid 10001 --create-home browser
COPY browser-worker/mcp-channel.mjs browser-worker/mcp-channel.test.mjs browser-worker/mcp-channel-security.test.mjs browser-worker/mcp-network.test.mjs ./
USER 10001:10001
CMD ["node", "--test", "--test-concurrency=1", "mcp-channel.test.mjs", "mcp-channel-security.test.mjs", "mcp-network.test.mjs"]
