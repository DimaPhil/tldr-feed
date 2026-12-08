# Agent notes

- Never read `.env` files. Production data: on the server run `docker compose exec -T app node …` with `process.env.DATABASE_URL` and print aggregates only; the connection string never leaves the container.
