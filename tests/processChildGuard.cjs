'use strict';

const { isMainThread } = require('node:worker_threads');
if (!isMainThread) throw new Error('Full test child ownership authority is unavailable in Workers');

module.exports = require('./processChildGuardSinks.cjs').install(false);
