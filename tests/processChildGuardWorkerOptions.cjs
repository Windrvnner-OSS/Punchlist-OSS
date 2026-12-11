'use strict';

const path = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const threads = require('node:worker_threads');
const fullEntry = path.join(__dirname, 'processChildGuard.cjs');
const viteEntry = path.join(__dirname, 'setup', 'preloadVite.cjs');
const workerEntry = path.join(__dirname, 'processChildGuardWorker.cjs');

function isGuardPath(argument) {
  if (typeof argument !== 'string') return false;
  const absolute = path.resolve(argument);
  if (process.platform !== 'win32') return absolute === fullEntry || absolute === workerEntry;
  return [fullEntry, workerEntry, viteEntry].some((entry) => entry.toLowerCase() === absolute.toLowerCase());
}

function isInlineGuardPreload(argument) {
  if (typeof argument !== 'string') return false;
  if (argument.startsWith('--require=')) return isGuardPath(argument.slice('--require='.length));
  return argument.startsWith('-r') && isGuardPath(argument.slice(2));
}

function keepSeparatePreload(args, index, remaining) {
  const preload = args[index + 1];
  if (isGuardPath(preload)) return;
  remaining.push(args[index]);
  if (index + 1 < args.length) remaining.push(preload);
}

function stripGuardPreloads(args) {
  const remaining = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--require' || argument === '-r') {
      keepSeparatePreload(args, index, remaining);
      index += 1;
    } else if (!isInlineGuardPreload(argument)) {
      remaining.push(argument);
    }
  }
  return remaining;
}

function observeWorker(worker, receive, site) {
  const original = worker.emit;
  Object.defineProperty(worker, 'emit', {
    configurable: true, writable: true,
    value(event, ...args) {
      if (event === 'message' && receive(args[0], site)) return true;
      return Reflect.apply(original, this, [event, ...args]);
    },
  });
  return worker;
}

function installWorkerWrapper(receive, currentSite) {
  const OriginalWorker = threads.Worker;
  function Worker(filename, options) {
    if (!new.target) throw new TypeError("Class constructor Worker cannot be invoked without 'new'");
    // Leave native validation in charge of null options and truthy non-array execArgv.
    if (options === null) return Reflect.construct(OriginalWorker, [filename, options], new.target);
    const args = options?.execArgv || process.execArgv;
    const prepared = Object.create(options === undefined ? null : Object(options));
    const execArgv = Array.isArray(args) ? ['--require', workerEntry, ...stripGuardPreloads(args)] : args;
    Object.defineProperty(prepared, 'execArgv', { value: execArgv });
    const site = currentSite?.();
    const worker = Reflect.construct(OriginalWorker, [filename, prepared], new.target);
    return receive ? observeWorker(worker, receive, site) : worker;
  }
  Object.setPrototypeOf(Worker, Object.getPrototypeOf(OriginalWorker));
  Object.defineProperty(Worker, 'prototype', { value: OriginalWorker.prototype, writable: false });
  Object.defineProperty(Worker.prototype, 'constructor', { value: Worker });
  threads.Worker = Worker;
  syncBuiltinESMExports();
}

module.exports = { installWorkerWrapper, stripGuardPreloads };
