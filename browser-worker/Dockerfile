FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS browser-base
WORKDIR /app/browser-worker
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/ms-playwright AD_SPENDING_ENABLED=false
COPY browser-worker/package.json browser-worker/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && node node_modules/playwright/cli.js install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* /root/.npm
RUN groupadd --gid 10001 browser \
    && useradd --uid 10001 --gid 10001 --create-home browser
USER 10001:10001

FROM browser-base AS desktop
USER root
RUN apt-get update -qq && apt-get install -y --no-install-recommends x11vnc=0.9.16-9 \
    && node node_modules/playwright/cli.js install --no-shell chromium \
    && rm -rf /var/lib/apt/lists/* /root/.npm
COPY browser-worker/ ./
COPY src/server/integrations/browser-rpc-protocol.ts /app/src/server/integrations/browser-rpc-protocol.ts
USER 10001:10001
CMD ["node", "run-desktop.mjs"]

FROM browser-base AS runtime
COPY browser-worker/mcp-channel.mjs browser-worker/egress-proxy.mjs browser-worker/login-context.mjs browser-worker/login-controller.mjs browser-worker/login-qr.mjs browser-worker/oauth-flow.mjs browser-worker/server.mjs browser-worker/session-supervisor.mjs browser-worker/session-child.mjs browser-worker/run-server.mjs ./
COPY browser-worker/desktop-capability.mjs browser-worker/desktop-client.mjs browser-worker/desktop-relay.mjs ./
COPY src/server/integrations/browser-rpc-protocol.ts /app/src/server/integrations/browser-rpc-protocol.ts
CMD ["node", "run-server.mjs"]
