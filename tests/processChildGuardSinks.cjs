'use strict';

const { ChildProcess } = require('node:child_process');
const { writeSync } = require('node:fs');
const { isMainThread, parentPort } = require('node:worker_threads');
const { int32, isExactSelf, effectiveHandleSignal, debugPid } = require('./processChildGuardSignals.cjs');
const { installWorkerWrapper } = require('./processChildGuardWorkerOptions.cjs');
const workerViolation = 'punchlist.testChildOwnership.workerViolation';
const siteKey = Symbol.for('punchlist.testChildOwnership.site');
const installKey = Symbol.for('punchlist.testChildOwnership.facade');

function sink(receiver, key, label, required = true) {
  const original = receiver?.[key];
  if (!required && original === undefined) return undefined;
  if (typeof original !== 'function') {
    throw new Error(`Test child guard on Node ${process.version}: missing sink ${label}`);
  }
  return { receiver, key, original };
}

function captureSinks() {
  const processHandle = process.binding('process_wrap').Process?.prototype;
  return {
    hasRef: sink(processHandle, 'hasRef', 'process_wrap.Process.prototype.hasRef'),
    spawn: sink(processHandle, 'spawn', 'process_wrap.Process.prototype.spawn'),
    nativeKill: sink(processHandle, 'kill', 'process_wrap.Process.prototype.kill'),
    spawnSync: sink(process.binding('spawn_sync'), 'spawn', 'spawn_sync.spawn'),
    pidKill: sink(process, '_kill', 'process._kill'),
    debug: sink(process, '_debugProcess', 'process._debugProcess', isMainThread),
    execve: sink(process, 'execve', 'process.execve', isMainThread && process.platform === 'linux'),
  };
}

function replace(entry, wrap) {
  if (entry) entry.receiver[entry.key] = wrap(entry.original);
}

function createFailureState() {
  let firstViolation;
  let pendingViolation;
  function record(error) {
    firstViolation ??= error;
    if (pendingViolation) return;
    pendingViolation = error;
    parentPort?.postMessage({ [workerViolation]: error });
  }
  function deny(operation, target) {
    const site = globalThis[siteKey]?.() ?? 'collection';
    const error = new Error(`Test child ownership denied ${operation} for ${target} during ${site}`);
    error.code = 'ERR_TEST_CHILD_OWNERSHIP';
    record(error);
    throw error;
  }
  function receive(message, site) {
    const error = message?.[workerViolation];
    if (!(error instanceof Error)) return false;
    const reported = new Error(`${error.message} (Worker created during ${site ?? 'collection'})`, { cause: error });
    reported.code = 'ERR_TEST_CHILD_OWNERSHIP';
    record(reported);
    return true;
  }
  process.on('exit', (code) => {
    if (!firstViolation || code !== 0 || Number(process.exitCode)) return;
    // The denial may have been caught and ignored; name it so the forced exit code 1 is never silent (#95).
    process.exitCode = 1;
    writeSync(2, `Test child ownership violation forced exit code 1: ${firstViolation.stack ?? firstViolation}\n`);
  });
  function takeViolation() {
    const error = pendingViolation;
    pendingViolation = undefined;
    return error;
  }
  return { deny, receive, getViolation: () => firstViolation, takeViolation };
}

function fileLabel(value) {
  return typeof value === 'string' ? JSON.stringify(value) : '<unknown executable>';
}

function launchLabel() {
  // Diagnostic only. A pre-captured public fork still reaches this same native denial.
  return /\bat (?:\S+\.)?fork \(node:child_process:/.test(new Error().stack ?? '') ? 'fork (spawn)' : 'spawn';
}

function installLaunchSinks(sinks, deny, bridge) {
  if (bridge) {
    const original = ChildProcess.prototype.spawn;
    ChildProcess.prototype.spawn = function spawn(options) {
      return bridge.enterLaunch(options, () => Reflect.apply(original, this, arguments));
    };
  }
  replace(sinks.spawn, (original) => function spawn(options) {
    const file = options?.file;
    if (!bridge?.consumeLaunch(options)) deny(launchLabel(), fileLabel(file));
    return Reflect.apply(original, this, arguments);
  });
  replace(sinks.spawnSync, (original) => function spawnSync(options) {
    if (!bridge?.consumeSync(options)) deny('spawnSync', fileLabel(options?.file));
    return Reflect.apply(original, this, arguments);
  });
  replace(sinks.execve, () => function execve(file) {
    deny('execve', fileLabel(file));
  });
}

function installSignalSinks(sinks, deny) {
  replace(sinks.pidKill, (original) => function pidKill(pid, signal) {
    if (arguments.length < 2) return Reflect.apply(original, this, arguments);
    const target = int32(pid);
    const delivery = int32(signal);
    if (delivery !== 0 && !isExactSelf(target)) deny('pidKill', target);
    return Reflect.apply(original, this, [target, delivery]);
  });
  replace(sinks.nativeKill, (original) => function handleKill(signal) {
    // Use the native brand check rather than trusting a JavaScript prototype chain.
    Reflect.apply(sinks.hasRef.original, this, []);
    const delivery = int32(signal);
    if (delivery !== 0) deny('handleKill', `PID ${this.pid ?? '<none>'}`);
    return Reflect.apply(original, this, [delivery]);
  });
  replace(sinks.debug, (original) => function debug(pid) {
    if (arguments.length === 0) return Reflect.apply(original, this, arguments);
    const target = debugPid(pid);
    if (!isExactSelf(target)) deny('debug', target);
    return Reflect.apply(original, this, [target]);
  });
}

function install(denyOnly) {
  const installed = Object.getOwnPropertyDescriptor(process, installKey)?.value;
  if (installed) return installed;
  const sinks = captureSinks();
  const { deny, receive, getViolation, takeViolation } = createFailureState();
  const bridge = denyOnly || !isMainThread ? undefined : require('./processChildGuardBridge.cjs').createBridge({
    deny,
    signalHandle: (handle, signal) => Reflect.apply(sinks.nativeKill.original, handle, [signal]),
    effectiveHandleSignal,
    signalPid: (pid, signal) => Reflect.apply(sinks.pidKill.original, process, [pid, signal]),
    debugProcess: sinks.debug && ((pid) => Reflect.apply(sinks.debug.original, process, [pid])),
  });
  installLaunchSinks(sinks, deny, bridge);
  installSignalSinks(sinks, deny);
  installWorkerWrapper(receive, () => globalThis[siteKey]?.());
  const facade = Object.freeze({ getViolation, takeViolation, ...bridge?.commands });
  Object.defineProperty(process, installKey, { value: facade });
  return facade;
}

module.exports = { install };
