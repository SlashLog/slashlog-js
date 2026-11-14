'use strict';

// Runs the destination through real pino, in-process and as a worker-thread transport, against a local HTTP server
// that answers like SlashLog's ingest. Batching, retries and the queue (sender.js) are tested in packages/winston.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const path = require('node:path');
const { spawn } = require('node:child_process');
const pino = require('pino');
const slashlog = require('..');

const TARGET = path.join(__dirname, '..', 'index.js');

async function fakeIngest(answer = () => 202) {
  const requests = [];
  const waiters = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') body = zlib.gunzipSync(body);
      requests.push({ headers: req.headers, url: req.url, logs: JSON.parse(body.toString()) });
      res.writeHead(answer(requests.length), { 'Content-Type': 'application/json' });
      res.end('{}');
      for (const w of waiters.splice(0)) w();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const logs = () => requests.flatMap((r) => r.logs);
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    logs,
    /** Resolves once at least n logs have arrived (fails after 5 s). */
    async waitFor(n) {
      const deadline = Date.now() + 5000;
      while (logs().length < n) {
        if (Date.now() > deadline) throw new Error(`got ${logs().length} logs, wanted ${n}`);
        await new Promise((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 100);
        });
      }
      return logs();
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function inProcess(ingest, opts = {}, pinoOpts = {}) {
  const errors = [];
  const stream = slashlog({ url: ingest.url, token: 'test-token', service: 'checkout', onError: (e) => errors.push(e), ...opts });
  const logger = pino({ level: 'trace', ...pinoOpts }, stream);
  return { stream, logger, errors };
}

test('in-process: sends the ingest schema with pino fields in meta', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { stream, logger } = inProcess(ingest);

  logger.info({ userId: 42, nested: { a: [1, 2] } }, 'user signed in');
  await stream.flush();

  const [req] = ingest.requests;
  assert.equal(req.url, '/v1/logs');
  assert.equal(req.headers.authorization, 'Bearer test-token');
  assert.equal(req.headers['content-encoding'], 'gzip');
  assert.match(req.headers['user-agent'], /^slashlog-pino\/\d/);
  const [log] = req.logs;
  assert.equal(log.service, 'checkout');
  assert.equal(log.level, 'info');
  assert.equal(log.message, 'user signed in');
  assert.equal(log.meta.userId, 42);
  assert.deepEqual(log.meta.nested, { a: [1, 2] });
  assert.equal(log.meta.pid, process.pid);
  assert.equal(typeof log.meta.hostname, 'string');
  assert.equal(log.meta.msg, undefined);
  assert.ok(Math.abs(Date.parse(log.timestamp) - Date.now()) < 5000);
});

test('levels: numbers to names, custom levels keep their number, labels pass through', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { stream, logger } = inProcess(ingest, {}, { customLevels: { notice: 35 } });

  logger.trace('t');
  logger.debug('d');
  logger.info('i');
  logger.notice('n');
  logger.warn('w');
  logger.error('e');
  logger.fatal('f');
  await stream.flush();

  assert.deepEqual(
    ingest.logs().map((l) => [l.level, l.meta.original_level]),
    [
      ['trace', undefined],
      ['debug', undefined],
      ['info', undefined],
      ['info', '35'],
      ['warn', undefined],
      ['error', undefined],
      ['fatal', undefined],
    ],
  );

  const labels = await fakeIngest();
  t.after(labels.close);
  const l2 = inProcess(labels, {}, { formatters: { level: (label) => ({ level: label }) } });
  l2.logger.warn('as a label');
  await l2.stream.flush();
  assert.equal(labels.logs()[0].level, 'warn');
});

test('source: a service field wins, then the logger name, then the option', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { stream, logger } = inProcess(ingest, {}, { name: 'billing-worker' });

  logger.info('named');
  logger.child({ service: 'payments' }).info('child service');
  await stream.flush();

  const [named, child] = ingest.logs();
  assert.equal(named.service, 'billing-worker');
  assert.equal(named.meta.name, undefined);
  assert.equal(child.service, 'payments');
});

test('errors: message from the error, stack in meta.err', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { stream, logger } = inProcess(ingest);

  logger.error(new Error('db down'));
  logger.error({ err: new TypeError('bad input') }, 'request failed');
  await stream.flush();

  const [a, b] = ingest.logs();
  assert.equal(a.message, 'db down');
  assert.equal(a.level, 'error');
  assert.match(a.meta.err.stack, /Error: db down/);
  assert.equal(b.message, 'request failed');
  assert.equal(b.meta.err.type, 'TypeError');
});

test('time formats: epoch ms, ISO and Unix seconds; no time', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const a = inProcess(ingest, {}, { timestamp: pino.stdTimeFunctions.isoTime });
  const b = inProcess(ingest, {}, { timestamp: pino.stdTimeFunctions.unixTime });
  const c = inProcess(ingest, {}, { timestamp: false });

  a.logger.info('iso');
  await a.stream.flush();
  b.logger.info('unix');
  await b.stream.flush();
  c.logger.info('none');
  await c.stream.flush();

  for (const log of ingest.logs()) {
    assert.ok(log.timestamp.endsWith('Z'), log.timestamp);
    assert.ok(Math.abs(Date.parse(log.timestamp) - Date.now()) < 5000, `${log.message} ${log.timestamp}`);
    assert.equal(log.meta.original_timestamp, undefined);
  }
});

test('messageKey, empty messages and lines that are not JSON', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { stream, logger } = inProcess(ingest, { messageKey: 'message' }, { messageKey: 'message' });

  logger.info('custom key');
  logger.info({ only: 'fields' });
  stream.write('plain text line\n');
  await stream.flush();

  const [custom, empty, plain] = ingest.logs();
  assert.equal(custom.message, 'custom key');
  assert.equal(custom.meta.message, undefined);
  assert.equal(empty.message, '(empty message)');
  assert.equal(empty.meta.only, 'fields');
  assert.equal(plain.message, 'plain text line');
  assert.equal(plain.level, 'info');
});

test('lines split across writes, multi-byte characters included', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const { stream } = inProcess(ingest);

  const line = Buffer.from(JSON.stringify({ level: 30, time: Date.now(), msg: 'héllo wörld ✓' }) + '\n');
  const cut = line.indexOf(Buffer.from('ö')) + 1; // inside the two bytes of ö
  stream.write(line.subarray(0, cut));
  stream.write(Buffer.concat([line.subarray(cut), line]));
  await stream.flush();

  assert.deepEqual(
    ingest.logs().map((l) => l.message),
    ['héllo wörld ✓', 'héllo wörld ✓'],
  );
});

test('without a token: sends nothing, logging still works', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const saved = process.env.SLASHLOG_TOKEN;
  delete process.env.SLASHLOG_TOKEN;
  t.after(() => {
    if (saved !== undefined) process.env.SLASHLOG_TOKEN = saved;
  });
  const { stream, logger, errors } = inProcess(ingest, { token: undefined });

  logger.info('nowhere');
  await stream.flush();

  assert.equal(stream.disabled, true);
  assert.equal(ingest.requests.length, 0);
  assert.match(errors[0].message, /no token/);
});

// transport.end() blocks this thread until the worker is done, and the fake ingest lives in this thread, so this test
// waits for the timed send; sending at exit is tested with a child process below.
test('as a pino transport (worker thread)', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  const transport = pino.transport({
    target: TARGET,
    options: { url: ingest.url, token: 'test-token', service: 'worker-app', flushInterval: 50 },
  });
  t.after(() => transport.end());
  const logger = pino({ name: 'worker-app' }, transport);

  logger.info({ orderId: 7 }, 'from the worker');
  logger.warn('second');
  const logs = await ingest.waitFor(2);

  assert.deepEqual(
    logs.map((l) => [l.service, l.level, l.message]),
    [
      ['worker-app', 'info', 'from the worker'],
      ['worker-app', 'warn', 'second'],
    ],
  );
  assert.equal(logs[0].meta.orderId, 7);
});

// A child process that logs through the transport and exits the way the test says.
function runChild(ingest, exitWith) {
  const script = `
    const pino = require(${JSON.stringify(require.resolve('pino'))});
    const transport = pino.transport({ target: ${JSON.stringify(TARGET)},
      options: { url: ${JSON.stringify(ingest.url)}, token: 'test-token', service: 'child', flushInterval: 60000 } });
    const logger = pino(transport);
    logger.info('${exitWith}');
    ${exitWith === 'process.exit' ? "setTimeout(() => process.exit(0), 50);" : ''}
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', reject);
    child.on('exit', resolve);
  });
}

test('as a transport: logs are sent when the process ends on its own', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  assert.equal(await runChild(ingest, 'natural exit'), 0);
  const logs = await ingest.waitFor(1);
  assert.equal(logs[0].message, 'natural exit');
});

test('as a transport: logs are sent on process.exit()', async (t) => {
  const ingest = await fakeIngest();
  t.after(ingest.close);
  assert.equal(await runChild(ingest, 'process.exit'), 0);
  const logs = await ingest.waitFor(1);
  assert.equal(logs[0].message, 'process.exit');
});
