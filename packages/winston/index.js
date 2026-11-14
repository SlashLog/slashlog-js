'use strict';

const Transport = require('winston-transport');
const { Sender, messageText, toISO, cleanService } = require('./sender');
const { version } = require('./package.json');

// winston keeps the level before colorize() under this symbol (triple-beam's LEVEL).
const LEVEL = Symbol.for('level');

// winston's npm levels that SlashLog doesn't group on its own; the rest (error, warn, info, debug, and the syslog
// levels) are kept as sent. The original goes to meta.original_level.
const LEVEL_MAP = { http: 'info', verbose: 'debug', silly: 'trace' };

// Keys of winston's info object that become fields of the log, not meta.
const OWN_KEYS = new Set(['level', 'message', 'timestamp', 'service']);

/**
 * A winston transport that sends logs to SlashLog's HTTP API in gzipped batches (see sender.js for batching,
 * retries and the queue).
 */
class SlashLogTransport extends Transport {
  constructor(opts = {}) {
    super(opts);
    this.name = opts.name || 'slashlog';
    this._sender = new Sender(opts, { name: '@slashlog/winston', agent: 'slashlog-winston', version });
  }

  /** True when no token was given: logs are accepted and discarded. */
  get disabled() {
    return this._sender.disabled;
  }

  log(info, callback) {
    setImmediate(() => this.emit('logged', info));
    if (!this._sender.disabled) {
      try {
        this._sender.add(this._entry(info));
      } catch (err) {
        this._sender.report(err);
      }
    }
    callback();
  }

  /** Sends every queued log now. Resolves once they're sent (or given up on); never rejects. */
  flush() {
    return this._sender.flush();
  }

  /** Called by winston when the transport is removed or the logger closes. */
  close() {
    return this._sender.close().then(() => {
      this.emit('closed');
    });
  }

  _entry(info) {
    const sent = String(info[LEVEL] ?? info.level ?? 'info');
    const lower = sent.toLowerCase();
    const level = LEVEL_MAP[lower] ?? lower;

    const meta = {};
    for (const key of Object.keys(info)) {
      if (!OWN_KEYS.has(key) && info[key] !== undefined) meta[key] = info[key];
    }
    if (level !== lower && meta.original_level === undefined) meta.original_level = sent;

    let timestamp = new Date().toISOString();
    if (info.timestamp !== undefined) {
      const t = toISO(info.timestamp);
      if (t) timestamp = t;
      else if (meta.original_timestamp === undefined) meta.original_timestamp = String(info.timestamp);
    }

    const service =
      typeof info.service === 'string' && cleanService(info.service) ? info.service : this._sender.service;

    return { timestamp, service, level, message: messageText(info.message), meta };
  }
}

module.exports = SlashLogTransport;
