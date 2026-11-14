# @slashlog/pino

A [pino](https://github.com/pinojs/pino) transport that sends your logs to [SlashLog](https://slashlog.dev) over HTTPS: batched, gzipped and retried, with no dependencies.

```sh
npm install @slashlog/pino
```

## Quick Start

1. In SlashLog, open **Destinations**, create one and copy its token.
2. Put the token in your app's environment (keep it out of git):

   ```sh
   SLASHLOG_TOKEN=your-token
   ```

3. Add the transport:

   ```js
   const pino = require('pino');

   const logger = pino({
     name: 'checkout-api', // the source name in SlashLog
     transport: {
       targets: [
         { target: 'pino/file', options: { destination: 1 } }, // keep printing to stdout
         { target: '@slashlog/pino' }, // reads SLASHLOG_TOKEN
       ],
     },
   });

   logger.info({ orderId: 1042, total: 59.9 }, 'order placed');
   ```

Logs show up on SlashLog's Logs page within a few seconds. As a transport, it runs in a worker thread, so sending never slows your app down.

Pass options as `{ target: '@slashlog/pino', options: { service: 'checkout-api' } }`. The only one you can't pass this way is `onError`, because pino sends options to the worker thread as plain data.

### Without a worker thread

```js
const pino = require('pino');
const slashlog = require('@slashlog/pino');

const stream = slashlog({ service: 'checkout-api' });
const logger = pino(stream);
```

This runs in your process. Call `await stream.flush()` before `process.exit()` or before a serverless handler returns. As a transport, pino does this for you.

## Options

Every option is optional.

| Option | Default | What it does |
|---|---|---|
| `token` | `SLASHLOG_TOKEN` | The destination's token. Without one, the transport sends nothing and says so once. |
| `service` | `SLASHLOG_SERVICE`, else the hostname | The source name for logs without a `service` field or a logger `name`. |
| `url` | `SLASHLOG_URL`, else `https://ingest.slashlog.dev` | Where to send. |
| `messageKey` | `msg` | Set it if you changed pino's `messageKey`. |
| `batchSize` | `500` | Logs per request (1–1,000). A full batch is sent immediately. |
| `flushInterval` | `1000` | Milliseconds before a batch that isn't full is sent. |
| `maxQueueSize` | `10000` | Logs held in memory while SlashLog can't be reached. Past it, the oldest are dropped. |
| `maxRetries` | `5` | Retries after a 429, a 5xx or a network error. |
| `timeout` | `10000` | Milliseconds to wait for each request. |
| `gzip` | `true` | Compresses request bodies. |
| `onError` | prints at most one line a minute | `(err) => {}` (without a worker thread only), called when logs couldn't be sent or were dropped. `err.status` is the HTTP status and `err.logs` is how many logs were lost. |

## How Your Logs Are Sent

- **Fields.** Each log becomes `{ timestamp, service, level, message, meta }`. Every other field (`pid`, `hostname`, your own) goes into `meta`, which you can search and filter on in SlashLog.
- **Source.** A `service` field (for example from `logger.child({ service: 'payments' })`) names the log's source. Without one, the logger's `name` is used, and without that, the `service` option.
- **Levels.** pino's levels are sent by name: `trace`, `debug`, `info`, `warn`, `error`, `fatal`. A custom level is sent as the standard level at or below it, with its number in `meta.original_level`.
- **Time.** pino's `time` in any of its formats (milliseconds, `isoTime`, `unixTime`). Without one, the time the log arrived is used.
- **Errors.** `logger.error(err)` sends the error's message as the message and its type and stack in `meta.err`.
- **Retries.** A busy or unreachable SlashLog (429, 503, a network error) is retried, waiting as long as SlashLog's `Retry-After` header asks or 1, 2, 4, 8… seconds (at most 30). A wrong token (401) or a rejected log (400) isn't retried.
- **Never crashes your app.** Send failures are reported, never thrown.

## Security

- The token is sent only in the `Authorization` header over HTTPS. It's never written to logs or error messages.
- SlashLog masks card numbers and secrets on arrival, so they're never stored. You can mask more on its **Masking** page.

Found a security issue? Email security@slashlog.dev rather than opening an issue.

## Requirements

Node.js 18 or later, and pino 7 or later.

## License

MIT
