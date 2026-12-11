'use strict';

const { isMainThread } = require('node:worker_threads');
const { int32, isExactSelf, effectiveHandleSignal, debugPid } = require('./processChildGuardSignals.cjs');
const { installWorkerWrapper } = require('./processChildGuardWorkerOptions.cjs');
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
  function deny(operation, target) {
    // Until the runner is wired, all calls have collection authority. The stack names the actual caller.
    const error = new Error(`Test child ownership denied ${operation} for ${target} during collection`);
    error.code = 'ERR_TEST_CHILD_OWNERSHIP';
    firstViolation ??= error;
    throw error;
  }
  process.on('exit', (code) => {
    if (firstViolation && code === 0 && !Number(process.exitCode)) process.exitCode = 1;
  });
  return { deny, getViolation: () => firstViolation };
}

function fileLabel(value) {
  return typeof value === 'string' ? JSON.stringify(value) : '<unknown executable>';
}

function installLaunchSinks(sinks, deny, consumeLaunch) {
  replace(sinks.spawn, (original) => function spawn(options) {
    const file = options?.file;
    if (!consumeLaunch(file)) deny('spawn', fileLabel(file));
    return Reflect.apply(original, this, arguments);
  });
  replace(sinks.spawnSync, () => function spawnSync(options) {
    deny('spawnSync', fileLabel(options?.file));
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
  const { deny, getViolation } = createFailureState();
  const bridge = denyOnly || !isMainThread ? undefined : require('./processChildGuardBridge.cjs').createBridge({
    deny,
    signalHandle: (handle, signal) => Reflect.apply(sinks.nativeKill.original, handle, [signal]),
    effectiveHandleSignal,
    debugProcess: sinks.debug && ((pid) => Reflect.apply(sinks.debug.original, process, [pid])),
  });
  installLaunchSinks(sinks, deny, bridge?.consumeLaunch ?? (() => false));
  installSignalSinks(sinks, deny);
  installWorkerWrapper();
  const facade = Object.freeze({ getViolation, ...bridge?.commands });
  Object.defineProperty(process, installKey, { value: facade });
  return facade;
}

module.exports = { install };
