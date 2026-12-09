FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS runtime
WORKDIR /app
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/ms-playwright AD_SPENDING_ENABLED=false
COPY --from=dependencies /app/node_modules/playwright-core ./node_modules/playwright-core/
RUN node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* /root/.npm
RUN groupadd --gid 10001 browser \
    && useradd --uid 10001 --gid 10001 --create-home browser
COPY browser-worker/ ./browser-worker/
USER 10001:10001
CMD ["node", "--test", "browser-worker/runtime.test.mjs", "browser-worker/image-layout.test.mjs"]
