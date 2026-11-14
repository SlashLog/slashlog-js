# @slashlog/winston

A [winston](https://github.com/winstonjs/winston) transport that sends your logs to [SlashLog](https://slashlog.dev) over HTTPS: batched, gzipped and retried, with no dependencies beyond winston's own.

```sh
npm install @slashlog/winston
```

## Quick Start

1. In SlashLog, open **Destinations**, create one and copy its token.
2. Put the token in your app's environment (keep it out of git):

   ```sh
   SLASHLOG_TOKEN=your-token
   ```

3. Add the transport:

   ```js
   const winston = require('winston');
   const SlashLogTransport = require('@slashlog/winston');

   const logger = winston.createLogger({
     level: 'info',
     format: winston.format.combine(winston.format.errors({ stack: true }), winston.format.json()),
     defaultMeta: { service: 'checkout-api' },
     transports: [new winston.transports.Console(), new SlashLogTransport()],
   });

   logger.info('order placed', { orderId: 1042, total: 59.9 });
   ```

Logs show up on SlashLog's Logs page within a few seconds.

ES modules and TypeScript work the same way:

```ts
import SlashLogTransport from '@slashlog/winston';
```

## Options

Every option is optional.

| Option | Default | What it does |
|---|---|---|
| `token` | `SLASHLOG_TOKEN` | The destination's token. Without one, the transport sends nothing and says so once. |
| `service` | `SLASHLOG_SERVICE`, else the hostname | The source name for logs that don't have a `service` field. |
| `url` | `SLASHLOG_URL`, else `https://ingest.slashlog.dev` | Where to send. |
| `level` | the logger's | The lowest level this transport sends (winston's standard option). |
| `batchSize` | `500` | Logs per request (1–1,000). A full batch is sent immediately. |
| `flushInterval` | `1000` | Milliseconds before a batch that isn't full is sent. |
| `maxQueueSize` | `10000` | Logs held in memory while SlashLog can't be reached. Past it, the oldest are dropped. |
| `maxRetries` | `5` | Retries after a 429, a 5xx or a network error. |
| `timeout` | `10000` | Milliseconds to wait for each request. |
| `gzip` | `true` | Compresses request bodies. |
| `onError` | prints at most one line a minute | `(err) => {}`, called when logs couldn't be sent or were dropped. `err.status` is the HTTP status and `err.logs` is how many logs were lost. |

## How Your Logs Are Sent

- **Fields.** Each log becomes `{ timestamp, service, level, message, meta }`. Every other field of the log goes into `meta`, which you can search and filter on in SlashLog.
- **Source.** A `service` field (often set with `defaultMeta`) names the log's source. Without one, the `service` option is used.
- **Levels.** `error`, `warn`, `info`, `debug` and the syslog levels are sent as they are. winston's `http` is sent as `info`, `verbose` as `debug` and `silly` as `trace`, with the original kept in `meta.original_level`. Colors from `format.colorize()` are never sent.
- **Time.** A `timestamp` field with a time zone (what `format.timestamp()` writes) is used. Without one, the time the log was written is used. A timestamp without a zone (`2026-11-14 10:00:00`) is kept in `meta.original_timestamp`.
- **Errors.** With `format.errors({ stack: true })`, the stack goes into `meta.stack`. Error objects inside meta are sent with their name, message and stack.
- **Retries.** A busy or unreachable SlashLog (429, 503, a network error) is retried, waiting as long as SlashLog's `Retry-After` header asks or 1, 2, 4, 8… seconds (at most 30). A wrong token (401) or a rejected log (400) isn't retried.
- **Never crashes your app.** Send failures go to `onError`, never to winston's `error` event, so a network problem can't throw.

## Before Your Process Exits

Queued logs are sent when the process exits on its own and when `logger.close()` is called. When you end the process yourself (`process.exit()`, a serverless function returning), send them first:

```js
const slashlog = new SlashLogTransport();
// …
await slashlog.flush();
process.exit(0);
```

On AWS Lambda and similar platforms, call `await slashlog.flush()` before your handler returns: a frozen function can't send.

## Security

- The token is sent only in the `Authorization` header over HTTPS. It's never written to logs or error messages.
- SlashLog masks card numbers and secrets on arrival, so they're never stored. You can mask more on its **Masking** page.

Found a security issue? Email security@slashlog.dev rather than opening an issue.

## Requirements

Node.js 18 or later, and winston 3.

## License

MIT
