const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const banner = `if (!globalThis.global) globalThis.global = globalThis;
if (!globalThis.process) globalThis.process = {
  env: { NODE_ENV: "production" },
  browser: true,
  version: "",
  versions: {},
  nextTick: function(cb) {
    var args = Array.prototype.slice.call(arguments, 1);
    Promise.resolve().then(function() { cb.apply(null, args); });
  }
};`;

fs.mkdirSync(path.join(__dirname, 'public'), { recursive: true });

esbuild.build({
  entryPoints: [path.join(__dirname, 'browser-telegram-entry.js')],
  outfile: path.join(__dirname, 'public', 'telegram-browser.js'),
  bundle: true,
  format: 'iife',
  globalName: 'telegramBrowser',
  platform: 'browser',
  mainFields: ['browser', 'module', 'main'],
  define: {
    'process.env.NODE_ENV': '"production"',
    'process.browser': 'true'
  },
  banner: { js: banner },
  inject: [path.join(__dirname, 'browser-shims.js')],
  alias: {
    crypto: 'crypto-browserify',
    util: 'util',
    os: 'os-browserify',
    net: 'net-browserify',
    events: 'events',
    stream: 'stream-browserify',
    buffer: 'buffer',
    process: 'process',
    path: 'path-browserify',
    fs: './browser-stubs.js',
    'node-localstorage': './browser-stubs.js',
    assert: 'assert',
    timers: 'timers-browserify',
    http: 'stream-http',
    constants: 'constants-browserify',
    url: 'url'
  }
}).then(() => {
  fs.copyFileSync(
    path.join(__dirname, 'public', 'telegram-browser.js'),
    path.join(__dirname, 'public', 'telegram.js')
  );
}).catch(error => {
  console.error(error);
  process.exit(1);
});
