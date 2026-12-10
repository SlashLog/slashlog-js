# Changelog

## Unreleased

## 0.1.1

- Published by SlashLog from GitHub Actions through npm trusted publishing, with provenance. No change in behavior.

## 0.1.0

- First release: a pino transport for SlashLog's HTTP API (`POST /v1/logs`), usable as a worker-thread transport (`target: '@slashlog/pino'`) or as a stream in-process. Gzipped batches of up to 1,000 logs and 900 KB, sent every second or when full. Retries on 429, 5xx and network errors (honoring `Retry-After`). A bounded in-memory queue. Logs are sent at process exit and on `process.exit()` when used as a transport. Source from `service`, the logger's `name` or `SLASHLOG_SERVICE`. No dependencies. TypeScript types included.
