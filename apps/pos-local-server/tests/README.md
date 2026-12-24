# POS server tests

They start the real POS server as its own process, on a throwaway database, next to a
pretend cloud and a pretend printer, and use it the way a busy restaurant does.
Nothing else is needed: `pnpm --filter @gusto/pos-local-server test`. Every address, key and
printer in `.env` is overridden, so no test can reach a live service.

| File | What it proves |
| --- | --- |
| `money` | Add-ons, discounts, splits, merges, printed bill = paid bill, cash drawer |
| `floor` | Tables, kitchen tickets, ten devices on the same six tables |
| `people` | PIN login, roles, strangers and faulty devices on the Wi-Fi |
| `input` | Nonsense in every field of every screen, damaged rows |
| `cloud` | Offline evening, flapping line, rejected uploads, bad downloads |
| `power` | Plug pulled in a rush, damaged database, copies, old databases, printers |
| `years` | A year of sales (58,400 orders) and 25 devices at once |

A new route needs a line in `input.test.ts`. A new screen that lists orders needs one in `years.test.ts`.
