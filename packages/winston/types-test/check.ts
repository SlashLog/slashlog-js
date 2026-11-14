import winston from 'winston';
import SlashLogTransport from '@slashlog/winston';

const transport = new SlashLogTransport({
  token: process.env.SLASHLOG_TOKEN,
  service: 'api',
  level: 'info',
  onError: (err) => console.error(err.status, err.logs, err.message),
});
const logger = winston.createLogger({ transports: [transport] });
logger.info('hi');
const done: Promise<void> = transport.flush();
const off: boolean = transport.disabled;
// @ts-expect-error unknown option
new SlashLogTransport({ batchsize: 5 });
void done; void off;
