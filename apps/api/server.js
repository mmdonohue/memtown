#!/usr/bin/env node
'use strict';

// Run the API locally: `MEMTOWN_HOME=… node server.js` (or with the Supabase
// variables). PORT defaults to 8787; PORT=0 picks a free one. Prints the
// address it listens on. Also serves the web page from public/.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { handlerFromEnv } = require('./lib/env');

const api = handlerFromEnv();
const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url.startsWith('/?')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(page);
  }
  return api(req, res);
});
server.listen(Number(process.env.PORT ?? 8787), '127.0.0.1', () => {
  process.stdout.write(`http://127.0.0.1:${server.address().port}\n`);
});
