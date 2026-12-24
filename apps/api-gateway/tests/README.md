# ERP tests

They start the real gateway against a throwaway Postgres and Redis and use it the
way the website and the tills do. Without the two variables below they are skipped.

```sh
docker run -d --rm --name erptest-pg -e POSTGRES_USER=t -e POSTGRES_PASSWORD=t -e POSTGRES_DB=erptest \
  --tmpfs /var/lib/postgresql/data -p 127.0.0.1:55432:5432 postgres:16-alpine -c max_connections=300
docker run -d --rm --name erptest-redis -p 127.0.0.1:56379:6379 redis:7-alpine

pnpm --dir packages/api-contracts build   # the gateway uses its dist
cd apps/api-gateway
ERP_TEST_DATABASE_URL=postgresql://t:t@127.0.0.1:55432/erptest \
ERP_TEST_REDIS_URL=redis://127.0.0.1:56379 pnpm test
```

They only run against localhost and a database with `erptest` in its name.

| File | What it proves |
| --- | --- |
| `isolation` | Every route, every role: nobody reads or changes another company's or branch's records |
| `references` | Ids of another company or branch inside a request are refused |
| `branches` | Opening, closing and deleting branches, staff moves, transfers, live updates |
| `together` | Many people doing the same thing at the same moment |
| `messy-input` | Empty, huge, malformed and nonsense input never causes a 500 |
| `money` | Reports, payroll, exports and a brand-new empty company |
| `doors` | Sign-in, tills, live connections, update checks and aggregator orders: guessing, bursts, damaged data, restarts |
| `heavy` | Big reports wait their turn, so tills and screens stay fast |
| `outage` | Postgres or Redis cut, frozen or restarted; shutdown during orders |

A new route needs a line in `catalogue.ts`: `isolation` and `messy-input` then cover it.
