# Changelog

## Unreleased

## 0.1.1

- Published by SlashLog from GitHub Actions through npm trusted publishing, with provenance.
- Internal: batching, retries and the queue moved to `sender.js`, shared with `@slashlog/pino`. No change in behavior.

## 0.1.0

- First release: a winston transport for SlashLog's HTTP API (`POST /v1/logs`). Gzipped batches of up to 1,000 logs and 900 KB, sent every second or when full. Retries on 429, 5xx and network errors (honoring `Retry-After`). A bounded in-memory queue. `flush()` for shutdown and serverless. Token, URL and source name from options or `SLASHLOG_TOKEN`, `SLASHLOG_URL` and `SLASHLOG_SERVICE`. TypeScript types included.
