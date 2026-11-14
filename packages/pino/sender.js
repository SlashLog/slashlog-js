'use strict';

// Shared by @slashlog/winston and @slashlog/pino: each package ships an identical copy of this file
// (`npm test` at the repo root fails when they differ). Change it in one package and copy it to the others.

const os = require('node:os');
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const gzip = promisify(zlib.gzip);

const DEFAULT_URL = 'https://ingest.slashlog.dev';
// Ingest's limits for POST /v1/logs: 1,000 logs and 1 MB on the wire per request.
const MAX_BATCH = 1000;
const MAX_BATCH_BYTES = 900 * 1024; // before gzip, so even incompressible text stays under 1 MB
const MAX_RETRY_WAIT = 30_000;
const ERROR_EVERY = 60_000; // the default onError prints at most one line a minute
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * Sends logs to SlashLog's HTTP API (POST /v1/logs) in gzipped batches. Logs are queued in memory (at most
 * maxQueueSize; the oldest are dropped past it) and sent every flushInterval or once batchSize are waiting.
 * Failed sends that can succeed later (429, 503, network errors) are retried with the server's Retry-After or a
 * growing wait. Failures go to onError, never thrown.
 *
 * `pkg` is { name, version } of the package using it, for the User-Agent and the default error lines.
 */
class Sender {
  constructor(opts, pkg) {
    this.pkg = pkg;
    this.token = opts.token ?? process.env.SLASHLOG_TOKEN ?? '';
    const base = String(opts.url || process.env.SLASHLOG_URL || DEFAULT_URL).replace(/\/+$/, '');
    this.endpoint = base + '/v1/logs';
    this.service = cleanService(opts.service || process.env.SLASHLOG_SERVICE || os.hostname()) || 'node';

    this.batchSize = clamp(opts.batchSize ?? 500, 1, MAX_BATCH);
    this.flushInterval = Math.max(0, opts.flushInterval ?? 1000);
    this.maxQueueSize = Math.max(1, opts.maxQueueSize ?? 10_000);
    this.maxRetries = Math.max(0, opts.maxRetries ?? 5);
    this.timeout = Math.max(1, opts.timeout ?? 10_000);
    this.compress = opts.gzip !== false;
    this.onError = typeof opts.onError === 'function' ? opts.onError : defaultOnError(pkg.name);

    this._queue = []; // JSON text of each log, serialized when added
    this._timer = null;
    this._sending = null;
    this._dropped = 0; // logs dropped because the queue was full, since the last report
    this._closed = false;

    this.disabled = !this.token;
    if (this.disabled) {
      this.report(new Error('no token: set the token option or SLASHLOG_TOKEN. Logs are not sent.'));
    }

    // Send what's left when the process is about to exit on its own (not on process.exit()).
    this._onBeforeExit = () => {
      if (this._queue.length) this.flush();
    };
    process.on('beforeExit', this._onBeforeExit);
  }

  /** Queues one log: { timestamp, service, level, message, meta }. */
  add(entry) {
    if (this.disabled) return;
    let json;
    try {
      json = safeStringify(entry);
    } catch (err) {
      this.report(err);
      return;
    }
    if (this._queue.length >= this.maxQueueSize) {
      this._queue.shift();
      this._dropped++;
    }
    this._queue.push(json);

    if (this._closed || this._queue.length >= this.batchSize) this.flush();
    else if (!this._sending) this._schedule();
  }

  /** Sends every queued log now. Resolves once they're sent (or given up on); never rejects. */
  flush() {
    this._clearTimer();
    return this._kick();
  }

  /** Sends what's queued; logs added later are sent at once. */
  close() {
    this._closed = true;
    process.removeListener('beforeExit', this._onBeforeExit);
    return this.flush();
  }

  report(err) {
    try {
      this.onError(err);
    } catch {
      // a throwing handler must never break logging
    }
  }

  // The timer doesn't keep the process alive; beforeExit sends what's left.
  _schedule() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._kick();
    }, this.flushInterval);
    this._timer.unref?.();
  }

  _clearTimer() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
  }

  // One send loop at a time; logs that arrive while it runs go out with it.
  _kick() {
    if (!this._sending) {
      this._sending = this._drain().finally(() => {
        this._sending = null;
        if (this._queue.length) this._schedule(); // added after the loop's last check
      });
    }
    return this._sending;
  }

  async _drain() {
    while (this._queue.length) {
      this._reportDropped();
      await this._send(this._takeBatch());
    }
    this._reportDropped();
  }

  _takeBatch() {
    let n = 0;
    let bytes = 2; // [ ]
    while (n < this._queue.length && n < this.batchSize) {
      const size = Buffer.byteLength(this._queue[n]) + (n ? 1 : 0);
      if (n && bytes + size > MAX_BATCH_BYTES) break;
      bytes += size;
      n++;
    }
    return this._queue.splice(0, n);
  }

  async _send(batch) {
    const raw = '[' + batch.join(',') + ']';
    const headers = {
      Authorization: 'Bearer ' + this.token,
      'Content-Type': 'application/json',
      'User-Agent': `${this.pkg.agent}/${this.pkg.version} node/${process.versions.node}`,
    };
    let body = raw;
    if (this.compress) {
      body = await gzip(raw);
      headers['Content-Encoding'] = 'gzip';
    }

    for (let attempt = 0; ; attempt++) {
      let status = 0;
      let wait = 0;
      let detail = '';
      try {
        const res = await fetch(this.endpoint, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(this.timeout),
        });
        status = res.status;
        if (res.ok) {
          await res.body?.cancel();
          return;
        }
        wait = retryAfter(res.headers.get('retry-after'));
        detail = await errorText(res);
      } catch (err) {
        detail = err && err.name === 'TimeoutError' ? `no answer in ${this.timeout} ms` : errMessage(err);
      }

      const retryable = status === 0 || RETRY_STATUS.has(status);
      if (!retryable || attempt >= this.maxRetries) {
        const err = new Error(
          `${batch.length} log${batch.length === 1 ? '' : 's'} not sent: ` +
            (status ? `HTTP ${status}` : 'network error') +
            (detail ? ` (${detail})` : '') +
            (status === 401 ? '. Check the token.' : ''),
        );
        err.status = status || undefined;
        err.logs = batch.length;
        this.report(err);
        return;
      }
      await sleep(wait || Math.min(MAX_RETRY_WAIT, 1000 * 2 ** attempt));
    }
  }

  _reportDropped() {
    if (!this._dropped) return;
    const err = new Error(`queue full: ${this._dropped} oldest logs dropped (maxQueueSize ${this.maxQueueSize})`);
    err.logs = this._dropped;
    this._dropped = 0;
    this.report(err);
  }
}

function defaultOnError(name) {
  let last = 0;
  let skipped = 0;
  return (err) => {
    const now = Date.now();
    if (now - last < ERROR_EVERY) {
      skipped++;
      return;
    }
    const more = skipped ? ` (${skipped} more since the last message)` : '';
    last = now;
    skipped = 0;
    // console, not the logger: logging our own failures through it could loop.
    console.error(`[${name}] ${err.message}${more}`);
  };
}

/** The message as text; never empty (ingest refuses an empty message). */
function messageText(message) {
  let text;
  if (typeof message === 'string') text = message;
  else if (message === undefined || message === null) text = '';
  else if (message instanceof Error) text = message.stack || message.message;
  else if (typeof message === 'object') text = safeStringify(message);
  else text = String(message);
  return text === '' ? '(empty message)' : text;
}

/** RFC 3339 in UTC, or null when the value isn't a time that names its zone. */
function toISO(value) {
  if (value instanceof Date) return isNaN(value) ? null : value.toISOString();
  if (typeof value === 'number') return isFinite(value) ? new Date(value).toISOString() : null;
  if (typeof value !== 'string') return null;
  // Only text that names its zone (Z or ±hh:mm): "2026-11-14 10:00:00" would be read in the server's zone.
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(value.trim())) return null;
  const d = new Date(value.trim().replace(' ', 'T'));
  return isNaN(d) ? null : d.toISOString();
}

function cleanService(s) {
  // eslint-disable-next-line no-control-regex
  return String(s).replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

/** JSON.stringify that survives circular references, BigInt and Error values. */
function safeStringify(value) {
  const seen = new WeakSet();
  return JSON.stringify(value, function (key, v) {
    if (typeof v === 'bigint') return v.toString();
    if (v instanceof Error) {
      const out = { name: v.name, message: v.message, stack: v.stack };
      for (const k of Object.keys(v)) out[k] = v[k];
      v = out;
    }
    if (v !== null && typeof v === 'object') {
      if (seen.has(v)) return '[Circular]';
      seen.add(v);
    }
    return v;
  });
}

function retryAfter(header) {
  if (!header) return 0;
  const secs = Number(header);
  if (Number.isFinite(secs)) return clamp(secs * 1000, 0, MAX_RETRY_WAIT);
  const at = Date.parse(header);
  return Number.isNaN(at) ? 0 : clamp(at - Date.now(), 0, MAX_RETRY_WAIT);
}

async function errorText(res) {
  try {
    const text = await res.text();
    const parsed = JSON.parse(text);
    return typeof parsed.error === 'string' ? parsed.error.slice(0, 200) : '';
  } catch {
    return '';
  }
}

function errMessage(err) {
  const cause = err && err.cause && err.cause.code ? ` ${err.cause.code}` : '';
  return ((err && err.message) || String(err)) + cause;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, Number(n) || 0));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { Sender, messageText, toISO, cleanService };
