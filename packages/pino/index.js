'use strict';

const { Writable } = require('node:stream');
const { StringDecoder } = require('node:string_decoder');
const { Sender, messageText, toISO, cleanService } = require('./sender');
const { version } = require('./package.json');

// pino's standard levels by number.
const LEVELS = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };
const STEPS = [60, 50, 40, 30, 20, 10];
const MAX_LINE = 1024 * 1024; // a line this long without a newline is sent as it is

/**
 * A pino destination that sends logs to SlashLog's HTTP API in gzipped batches (see sender.js for batching,
 * retries and the queue). Use it as a transport (pino.transport({ target: '@slashlog/pino', options })), which
 * runs in a worker thread, or pass it to pino directly: pino(slashlog(options)).
 */
function slashlog(opts = {}) {
  const sender = new Sender(opts, { name: '@slashlog/pino', agent: 'slashlog-pino', version });
  const messageKey = opts.messageKey || 'msg';
  const decoder = new StringDecoder('utf8');
  let rest = '';

  const take = (line) => {
    if (!line.trim()) return;
    try {
      sender.add(toEntry(line, messageKey, sender.service));
    } catch (err) {
      sender.report(err);
    }
  };

  const stream = new Writable({
    write(chunk, encoding, callback) {
      if (!sender.disabled) {
        rest += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        let i;
        while ((i = rest.indexOf('\n')) !== -1) {
          take(rest.slice(0, i));
          rest = rest.slice(i + 1);
        }
        if (rest.length > MAX_LINE) {
          take(rest);
          rest = '';
        }
      }
      callback();
    },
    final(callback) {
      rest += decoder.end();
      take(rest);
      rest = '';
      sender.close().then(() => callback());
    },
  });

  /** Sends every queued log now. Resolves once they're sent (or given up on); never rejects. */
  stream.flush = () => sender.flush();
  Object.defineProperty(stream, 'disabled', { get: () => sender.disabled, enumerable: true });
  return stream;
}

/** One pino line → { timestamp, service, level, message, meta }. A line that isn't JSON is sent as its text. */
function toEntry(line, messageKey, defaultService) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    obj = null;
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    return { timestamp: new Date().toISOString(), service: defaultService, level: 'info', message: line, meta: {} };
  }

  const meta = {};
  for (const key of Object.keys(obj)) {
    if (key !== 'level' && key !== 'time' && key !== messageKey && key !== 'service') meta[key] = obj[key];
  }

  const { level, original } = levelOf(obj.level);
  if (original !== undefined && meta.original_level === undefined) meta.original_level = original;

  let timestamp = new Date().toISOString();
  if (obj.time !== undefined) {
    // pino writes milliseconds (default), ISO text (isoTime) or seconds (unixTime).
    const t = toISO(typeof obj.time === 'number' && obj.time < 1e11 ? obj.time * 1000 : obj.time);
    if (t) timestamp = t;
    else if (meta.original_timestamp === undefined) meta.original_timestamp = String(obj.time);
  }

  // The source: a service field, else the logger's name (pino's `name` option), else the configured one.
  let service = defaultService;
  if (typeof obj.service === 'string' && cleanService(obj.service)) service = obj.service;
  else if (typeof obj.name === 'string' && cleanService(obj.name)) {
    service = obj.name;
    delete meta.name;
  }

  let message = obj[messageKey];
  if ((message === undefined || message === '') && obj.err && typeof obj.err.message === 'string') {
    message = obj.err.message;
  }

  return { timestamp, service, level, message: messageText(message), meta };
}

function levelOf(value) {
  if (typeof value === 'number') {
    if (LEVELS[value]) return { level: LEVELS[value] };
    // A custom level by number: the standard level at or below it, keeping the number.
    const step = STEPS.find((n) => value >= n) ?? 10;
    return { level: LEVELS[step], original: String(value) };
  }
  if (typeof value === 'string' && value.trim()) return { level: value.trim().toLowerCase() };
  return { level: 'info' };
}

module.exports = slashlog;
