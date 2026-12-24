# Sync worker tests

They start the real worker against a throwaway Postgres and Redis, then replay events out of order,
cut the network, freeze the database, wipe Redis and `kill -9` the worker. Without the two variables below they are skipped.

```sh
docker run -d --name synctest-pg -p 127.0.0.1:55432:5432 -e POSTGRES_USER=t -e POSTGRES_PASSWORD=t -e POSTGRES_DB=synctest postgres:16-alpine
docker run -d --name synctest-redis -p 127.0.0.1:56379:6379 redis:7-alpine
export SYNC_TEST_DATABASE_URL=postgresql://t:t@127.0.0.1:55432/synctest SYNC_TEST_REDIS_URL=redis://127.0.0.1:56379
(cd packages/db-schema && DATABASE_URL=$SYNC_TEST_DATABASE_URL pnpm exec drizzle-kit migrate --config=drizzle.config.cloud.ts)
pnpm --filter @gusto/sync-worker test
```

Test files run side by side: each uses its own copy of the database (`synctest_1` …) and its own Redis database number.
