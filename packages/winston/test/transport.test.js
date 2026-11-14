'use strict';

// Runs the transport against a local HTTP server that answers like SlashLog's ingest.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const winston = require('winston');
const SlashLogTransport = require('..');

/** A fake ingest: records each request; `answer(req, n)` picks the status (default 202). */
async function fakeIngest(answer = () => ({ status: 202 })) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') body = zlib.gunzipSync(body);
      const r = { headers: req.headers, url: req.url, logs: JSON.parse(body.toString()) };
      requests.push(r);
      const { status, headers = {}, error } = answer(r, requests.length);
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(error ? { error } : {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

function setup(ingest, opts = {}, loggerOpts = {}) {
  const errors = [];
  const transport = new SlashLogTransport({
    url: ingest.url,
    token: 'test-token',
    service: 'checkout',
    onError: (e) => errors.push(e),
    ...opts,
  });
  const logger = winston.createLogger({ level: 'silly', transports: [transport], ...loggerOpts });
  return { transport, logger, errors };
}

test('sends a batch with the token, gzip and the ingest schema', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { transport, logger } = setup(ingest);

  logger.info('user signed in', { userId: 42, nested: { a: [1, 2] } });
  logger.warn('slow query');
  await transport.flush();

  assert.equal(ingest.requests.length, 1);
  const [req] = ingest.requests;
  assert.equal(req.url, '/v1/logs');
  assert.equal(req.headers.authorization, 'Bearer test-token');
  assert.equal(req.headers['content-encoding'], 'gzip');
  assert.match(req.headers['user-agent'], /^slashlog-winston\/\d/);
  assert.equal(req.logs.length, 2);

  const [first, second] = req.logs;
  assert.equal(first.service, 'checkout');
  assert.equal(first.level, 'info');
  assert.equal(first.message, 'user signed in');
  assert.deepEqual(first.meta, { userId: 42, nested: { a: [1, 2] } });
  assert.ok(!Number.isNaN(Date.parse(first.timestamp)) && first.timestamp.endsWith('Z'));
  assert.equal(second.level, 'warn');
});

test('maps winston-only levels and keeps the original; colorize does not leak escape codes', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { transport, logger } = setup(ingest, {}, { format: winston.format.colorize() });

  logger.http('GET /health 200');
  logger.verbose('cache warm');
  logger.silly('tick');
  logger.error('boom');
  await transport.flush();

  const logs = ingest.requests[0].logs;
  assert.deepEqual(
    logs.map((l) => [l.level, l.meta.original_level]),
    [
      ['info', 'http'],
      ['debug', 'verbose'],
      ['trace', 'silly'],
      ['error', undefined],
    ],
  );
});

test('a service field (defaultMeta) names the source and leaves meta', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { transport, logger } = setup(ingest, {}, { defaultMeta: { service: 'user-service', region: 'us' } });

  logger.info('hello');
  await transport.flush();

  const [log] = ingest.requests[0].logs;
  assert.equal(log.service, 'user-service');
  assert.deepEqual(log.meta, { region: 'us' });
});

test('timestamps: ISO kept, zone-less text kept in meta, never rejected', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { transport, logger } = setup(ingest);

  logger.info('a', { timestamp: '2026-11-14T10:00:00.123+02:00' });
  logger.info('b', { timestamp: '2026-11-14 10:00:00' });
  logger.info('c', { timestamp: 'yesterday' });
  await transport.flush();

  const [a, b, c] = ingest.requests[0].logs;
  assert.equal(a.timestamp, '2026-11-14T08:00:00.123Z');
  assert.equal(b.meta.original_timestamp, '2026-11-14 10:00:00');
  assert.equal(c.meta.original_timestamp, 'yesterday');
  for (const l of [b, c]) assert.ok(l.timestamp.endsWith('Z'));
});

test('errors, empty messages, circular and BigInt values are sent, not thrown', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { transport, logger } = setup(ingest, {}, { format: winston.format.errors({ stack: true }) });

  const circular = { name: 'loop' };
  circular.self = circular;
  logger.error(new Error('db down'));
  logger.log({ level: 'info', message: '' });
  logger.info('weird', { circular, big: 10n, err: new TypeError('bad') });
  await transport.flush();

  const [err, empty, weird] = ingest.requests[0].logs;
  assert.equal(err.message, 'db down');
  assert.match(err.meta.stack, /Error: db down/);
  assert.equal(empty.message, '(empty message)');
  assert.equal(weird.meta.circular.self, '[Circular]');
  assert.equal(weird.meta.big, '10');
  assert.equal(weird.meta.err.name, 'TypeError');
  assert.equal(weird.meta.err.message, 'bad');
});

test('splits into batches of batchSize and sends a full batch without waiting', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { transport, logger } = setup(ingest, { batchSize: 3, flushInterval: 60_000 });

  for (let i = 0; i < 7; i++) logger.info(`line ${i}`);
  await transport.flush();

  assert.deepEqual(
    ingest.requests.map((r) => r.logs.length),
    [3, 3, 1],
  );
  assert.deepEqual(
    ingest.requests.flatMap((r) => r.logs.map((l) => l.message)),
    [0, 1, 2, 3, 4, 5, 6].map((i) => `line ${i}`),
  );
});

test('keeps each request under 1 MB by size, not only by count', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { transport, logger } = setup(ingest, { gzip: false });

  const big = 'x'.repeat(200 * 1024);
  for (let i = 0; i < 10; i++) logger.info(big);
  await transport.flush();

  assert.ok(ingest.requests.length >= 3);
  for (const r of ingest.requests) assert.ok(JSON.stringify(r.logs).length < 1024 * 1024);
  assert.equal(
    ingest.requests.reduce((n, r) => n + r.logs.length, 0),
    10,
  );
});

test('sends on the timer when the batch is not full', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { logger } = setup(ingest, { flushInterval: 50 });

  logger.info('later');
  assert.equal(ingest.requests.length, 0);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(ingest.requests.length, 1);
});

test('retries 429 and 503 after Retry-After, then succeeds', async (t) => {
  const ingest = await fakeIngest((_r, n) =>
    n === 1
      ? { status: 429, headers: { 'Retry-After': '0' }, error: 'rate limit exceeded' }
      : n === 2
        ? { status: 503, headers: { 'Retry-After': '0' }, error: 'log queue is full, retry later' }
        : { status: 202 },
  );
  t.after(ingest.close);
  const { transport, logger, errors } = setup(ingest);

  logger.info('eventually');
  await transport.flush();

  assert.equal(ingest.requests.length, 3);
  assert.deepEqual(errors, []);
});

test('gives up after maxRetries and reports how many logs were lost', async (t) => {
  const ingest = await fakeIngest(() => ({ status: 503, headers: { 'Retry-After': '0' }, error: 'down' }));
  t.after(ingest.close);
  const { transport, logger, errors } = setup(ingest, { maxRetries: 2 });

  logger.info('a');
  logger.info('b');
  await transport.flush();

  assert.equal(ingest.requests.length, 3);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].status, 503);
  assert.equal(errors[0].logs, 2);
  assert.match(errors[0].message, /HTTP 503 \(down\)/);
});

test('does not retry 401 or 400, and never puts the token in the error', async (t) => {
  const ingest = await fakeIngest((_r, n) =>
    n === 1 ? { status: 401, error: 'invalid token' } : { status: 400, error: 'message is required' },
  );
  t.after(ingest.close);
  const { transport, logger, errors } = setup(ingest);

  logger.info('a');
  await transport.flush();
  logger.info('b');
  await transport.flush();

  assert.equal(ingest.requests.length, 2);
  assert.equal(errors.length, 2);
  assert.equal(errors[0].status, 401);
  assert.match(errors[0].message, /Check the token/);
  assert.equal(errors[1].status, 400);
  for (const e of errors) assert.ok(!e.message.includes('test-token'));
});

test('retries network errors', async (t) => {
  const ingest = await fakeIngest();
  await ingest.close(); // nothing listens on this port now
  const { transport, logger, errors } = setup(ingest, { maxRetries: 1 });

  logger.info('lost');
  const started = Date.now();
  await transport.flush();

  assert.equal(errors.length, 1);
  assert.equal(errors[0].status, undefined);
  assert.match(errors[0].message, /network error/);
  assert.ok(Date.now() - started >= 900); // waited once before the retry
});

test('drops the oldest logs past maxQueueSize and says how many', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { transport, logger, errors } = setup(ingest, { maxQueueSize: 5, flushInterval: 60_000 });

  for (let i = 0; i < 8; i++) logger.info(`line ${i}`);
  await transport.flush();

  const sent = ingest.requests.flatMap((r) => r.logs.map((l) => l.message));
  assert.deepEqual(sent, [3, 4, 5, 6, 7].map((i) => `line ${i}`));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].logs, 3);
});

test('without a token: warns once, sends nothing, logging still works', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const saved = process.env.SLASHLOG_TOKEN;
  delete process.env.SLASHLOG_TOKEN;
  t.after(() => {
    if (saved !== undefined) process.env.SLASHLOG_TOKEN = saved;
  });
  const { transport, logger, errors } = setup(ingest, { token: undefined });

  logger.info('nowhere');
  await transport.flush();

  assert.equal(transport.disabled, true);
  assert.equal(ingest.requests.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /no token/);
});

test('reads token, url and service from the environment', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const keys = ['SLASHLOG_TOKEN', 'SLASHLOG_URL', 'SLASHLOG_SERVICE'];
  const saved = keys.map((k) => process.env[k]);
  t.after(() =>
    keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i]))),
  );
  process.env.SLASHLOG_TOKEN = 'env-token';
  process.env.SLASHLOG_URL = ingest.url + '/';
  process.env.SLASHLOG_SERVICE = 'env-service';

  const transport = new SlashLogTransport();
  const logger = winston.createLogger({ transports: [transport] });
  logger.info('from env');
  await transport.flush();

  const [req] = ingest.requests;
  assert.equal(req.url, '/v1/logs');
  assert.equal(req.headers.authorization, 'Bearer env-token');
  assert.equal(req.logs[0].service, 'env-service');
});

test('logger.close() sends what is queued', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { transport, logger } = setup(ingest, { flushInterval: 60_000 });

  logger.info('last words');
  const closed = new Promise((resolve) => transport.once('closed', resolve));
  logger.close();
  await closed;

  assert.equal(ingest.requests.length, 1);
  assert.equal(ingest.requests[0].logs[0].message, 'last words');
});

test('a throwing onError never breaks logging', async (t) => {
  const ingest = await fakeIngest(() => ({ status: 400, error: 'bad' }));
  t.after(ingest.close);
  const { transport, logger } = setup(ingest, {
    onError: () => {
      throw new Error('handler bug');
    },
  });

  logger.info('a');
  await transport.flush();
  logger.info('b');
  await transport.flush();
  assert.equal(ingest.requests.length, 2);
});
