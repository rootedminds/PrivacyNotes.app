FROM node:22-alpine AS builder
WORKDIR /src/application
RUN npm install -g pnpm@8.15.0

COPY application/package.json application/pnpm-workspace.yaml application/tsconfig.base.json ./
COPY application/packages/shared/package.json packages/shared/package.json
COPY application/packages/web/package.json packages/web/package.json
COPY application/packages/clipper/package.json packages/clipper/package.json
COPY application/packages/cli/package.json packages/cli/package.json
COPY application/packages/desktop/package.json packages/desktop/package.json
COPY application/packages/extension/package.json packages/extension/package.json

RUN pnpm install --no-frozen-lockfile

COPY application/ ./
RUN pnpm build:homelab

FROM node:22-alpine
WORKDIR /app

COPY homelab-server/package.json homelab-server/server.mjs ./
COPY --from=builder /src/application/packages/web/dist ./web-dist

ENV PORT=8787
ENV HOST=0.0.0.0
ENV DATA_DIR=/data
ENV WEB_DIST_DIR=/app/web-dist

VOLUME ["/data"]
EXPOSE 8787

CMD ["node", "server.mjs"]
