import TransportStream = require('winston-transport');

declare namespace SlashLogTransport {
  interface SlashLogOptions extends TransportStream.TransportStreamOptions {
    /** Destination token from SlashLog › Destinations. Default: the SLASHLOG_TOKEN environment variable. Without one, nothing is sent. */
    token?: string;
    /** Ingest address. Default: SLASHLOG_URL, else https://ingest.slashlog.dev. */
    url?: string;
    /** Source name for logs that don't carry a `service` field. Default: SLASHLOG_SERVICE, else the hostname. */
    service?: string;
    /** Logs per request, 1–1000. Default 500. */
    batchSize?: number;
    /** Milliseconds to wait before sending a batch that isn't full. Default 1000. */
    flushInterval?: number;
    /** Logs held in memory while SlashLog can't be reached; the oldest are dropped past it. Default 10000. */
    maxQueueSize?: number;
    /** Retries of a batch after a 429, 5xx or network error. Default 5. */
    maxRetries?: number;
    /** Milliseconds to wait for each request. Default 10000. */
    timeout?: number;
    /** Gzip request bodies. Default true. */
    gzip?: boolean;
    /** Called when logs couldn't be sent or were dropped. Default: one console.error line a minute at most. */
    onError?: (err: SlashLogError) => void;
  }

  interface SlashLogError extends Error {
    /** HTTP status SlashLog answered, when it answered. */
    status?: number;
    /** How many logs were lost. */
    logs?: number;
  }
}

declare class SlashLogTransport extends TransportStream {
  constructor(opts?: SlashLogTransport.SlashLogOptions);
  /** True when no token was given: logs are accepted and discarded. */
  readonly disabled: boolean;
  /** Sends every queued log now. Resolves when they're sent or given up on; never rejects. */
  flush(): Promise<void>;
  close(): Promise<void>;
}

export = SlashLogTransport;
