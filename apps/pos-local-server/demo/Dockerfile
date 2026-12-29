# Demo POS for store reviewers (see demo/README.md). Build from the repo root:
#   docker build -f apps/pos-local-server/demo/Dockerfile -t a9-demo-pos .
FROM node:22-alpine AS build
RUN apk add --no-cache libc6-compat python3 make g++
WORKDIR /app
RUN corepack enable pnpm
COPY . .
RUN pnpm install --frozen-lockfile --filter "@gusto/pos-local-server..."
RUN pnpm --filter "@gusto/pos-local-server..." build
# The one package that cannot be bundled, in the version the server uses
RUN V=$(node -p "require('./apps/pos-local-server/node_modules/better-sqlite3/package.json').version") \
 && mkdir /native && cd /native && npm init -y >/dev/null && npm install --no-audit --no-fund "better-sqlite3@$V"

# Only the bundled server, its migrations and the demo files: no source, no .env
FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/apps/pos-local-server/dist/index.js apps/pos-local-server/dist/index.js
COPY --from=build /app/apps/pos-local-server/package.json apps/pos-local-server/package.json
COPY --from=build /app/packages/db-schema/drizzle/local packages/db-schema/drizzle/local
COPY apps/pos-local-server/demo/start-demo.mjs apps/pos-local-server/demo/demo-data.mjs apps/pos-local-server/demo/
COPY --from=build /native/node_modules node_modules
USER node
ENV PORT=8080
EXPOSE 8080
CMD ["node", "apps/pos-local-server/demo/start-demo.mjs"]
