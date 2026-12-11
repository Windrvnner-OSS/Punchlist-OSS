'use strict';

const { fileURLToPath } = require('node:url');
const { stripGuardPreloads } = require('./processChildGuardWorkerOptions.cjs');

function copyArray(value) {
  return Array.isArray(value) ? Array.from(value) : value;
}

function copyEnvironment(environment) {
  const result = Object.create(null);
  for (const key in environment) {
    const value = environment[key];
    if (value !== undefined) result[key] = `${value}`;
  }
  return result;
}

function prepareOptions(options) {
  const prepared = { __proto__: null, ...options };
  prepared.env = copyEnvironment(prepared.env || process.env);
  if (prepared.cwd instanceof URL) prepared.cwd = fileURLToPath(prepared.cwd);
  prepared.stdio = copyArray(prepared.stdio);
  return prepared;
}

function forkArguments(options) {
  const inherited = process.execArgv;
  const effective = options.execArgv || inherited;
  if (!Array.isArray(effective)) return effective;
  const args = Array.from(effective);
  if (effective === inherited && process._eval != null) {
    const index = args.lastIndexOf(process._eval);
    if (index > 0) args.splice(index - 1, 2);
  }
  return stripGuardPreloads(args);
}

function prepareLaunch(operation, file, args, options) {
  const target = operation === 'fork' && file instanceof URL ? fileURLToPath(file) : file;
  if (typeof target !== 'string' || !Array.isArray(args)) {
    throw new TypeError('Owned launch requires a file and argument array');
  }
  const argv = Array.from(args);
  if (argv.some((argument) => typeof argument !== 'string')) throw new TypeError('Expected string arguments');
  const prepared = prepareOptions(options);
  if (operation === 'fork') {
    prepared.execArgv = forkArguments(prepared);
    return { target, argv, prepared, executable: prepared.execPath || process.execPath };
  }
  if (prepared.shell) throw new TypeError('Owned spawn requires a direct executable');
  return { target, argv, prepared, executable: target };
}

module.exports = { prepareLaunch };
