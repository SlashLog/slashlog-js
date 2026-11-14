# SlashLog for JavaScript

Open-source packages for sending logs to [SlashLog](https://slashlog.dev).

| Package | For |
|---|---|
| [`@slashlog/winston`](packages/winston) | [winston](https://github.com/winstonjs/winston) |
| [`@slashlog/pino`](packages/pino) | [pino](https://github.com/pinojs/pino) |

## Development

```sh
npm ci
npm test
```

`.npmrc` keeps installs safe: no install scripts run, and only versions at least 7 days old are installed.

## Releasing

1. Update the package's `version` in its `package.json` and move its `CHANGELOG.md` entries under the new version.
2. Commit, then tag and push `<package>-v<version>`, e.g. `git tag pino-v0.1.0 && git push origin main pino-v0.1.0`.
3. Approve the run in the GitHub environment `npm`. The **Publish** workflow tests and publishes it to npm with
   provenance, through npm trusted publishing (no token).

Batching, retries and the queue live in `sender.js`, one identical copy per package (each package installs alone).
Change it in one package and copy it to the others: `npm test` fails while they differ.

## Security

Email security@slashlog.dev; see [SECURITY.md](SECURITY.md).

## License

MIT
