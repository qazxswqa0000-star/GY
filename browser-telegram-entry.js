import { Buffer } from 'buffer';
import process from 'process';
import { TelegramClient } from './node_modules/telegram/client/TelegramClient.js';
import { StringSession } from './node_modules/telegram/sessions/StringSession.js';
import * as uploads from './node_modules/telegram/client/uploads.js';

globalThis.Buffer = Buffer;
globalThis.global = globalThis;
globalThis.process = globalThis.process || {
  env: { NODE_ENV: 'production' },
  browser: true,
  version: '',
  versions: {},
  nextTick: (cb, ...args) => Promise.resolve().then(() => cb(...args))
};
const telegram = {
  TelegramClient,
  sessions: { StringSession },
  client: { uploads }
};
globalThis.telegram = telegram;
