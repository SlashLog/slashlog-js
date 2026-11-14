# SlashLog for JavaScript

Open-source packages for sending logs to [SlashLog](https://slashlog.dev).

| Package | For |
|---|---|
| [`@slashlog/winston`](packages/winston) | [winston](https://github.com/winstonjs/winston) |

## Development

```sh
npm ci
npm test
```

`.npmrc` keeps installs safe: no install scripts run, and only versions at least 7 days old are installed.

## Releasing

1. Update the package's `version` in its `package.json` and move its `CHANGELOG.md` entries under the new version.
2. Commit, then tag and push: `git tag winston-v0.1.0 && git push origin main winston-v0.1.0`.
3. The **Publish** workflow tests and publishes it to npm with provenance.

## Security

Email security@slashlog.dev; see [SECURITY.md](SECURITY.md).

## License

MIT
