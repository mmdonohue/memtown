'use strict';

// Vercel entry: every /v1/* request is rewritten here (vercel.json). The
// catalog opens once per instance and is reused across requests.

const { handlerFromEnv } = require('../lib/env');

let handler = null;
module.exports = (req, res) => {
  if (!handler) handler = handlerFromEnv();
  return handler(req, res);
};
