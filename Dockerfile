FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
ENV NEXT_TELEMETRY_DISABLED=1
COPY --chown=node:node .next/standalone ./
COPY --chown=node:node .next/static ./.next/static
COPY --chown=node:node node_modules ./node_modules
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node browser-worker/desktop-capability.mjs ./browser-worker/desktop-capability.mjs
COPY --chown=node:node db ./db
COPY --chown=node:node package.json tsconfig.json ./
USER node
EXPOSE 3000
CMD ["node", "scripts/serve.mjs"]
