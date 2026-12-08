# Agent notes

- Never read `.env` files. Production data: on the server run `docker compose exec -T app node …` with `process.env.DATABASE_URL` and print aggregates only; the connection string never leaves the container.
- Production Postgres is Neon at about 70 ms per round trip: a per-row query loop, or a `Promise.all` of one query per row, that is instant locally costs seconds per hundred rows. Batch reads and writes.
- UI: minimal; prefer `data-tip` tooltips over explanatory text.
