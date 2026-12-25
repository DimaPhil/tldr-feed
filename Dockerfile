FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV CI=true
RUN npm install -g pnpm@11.28.6
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.build.json ./
# The shared contract is a workspace package: installing builds it (`prepare`), so its sources come
# first. The public site (`showcase/`) is left out of the image, and with it Next.js.
COPY packages/showcase-contract ./packages/showcase-contract
RUN pnpm install --frozen-lockfile --filter "tldr-feed..."
COPY src ./src
RUN pnpm build && pnpm prune --prod --ignore-scripts

FROM node:22-bookworm-slim
ENV NODE_ENV=production PORT=4002 DATA_DIR=/data FRAMES_DIR=/frames
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
# `node_modules/@tldr-feed/showcase-contract` links here; its own `node_modules` links back.
COPY --from=build --chown=node:node /app/packages/showcase-contract/package.json ./packages/showcase-contract/package.json
COPY --from=build --chown=node:node /app/packages/showcase-contract/dist ./packages/showcase-contract/dist
COPY --from=build --chown=node:node /app/packages/showcase-contract/node_modules ./packages/showcase-contract/node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node public ./public
RUN mkdir -p /data /frames && chown node:node /data /frames
USER node
EXPOSE 4002
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4002/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
