'use strict';

const { constants } = require('node:os');
const { spawn, fork, execFile } = require('node:child_process');
const { prepareLaunch } = require('./processChildGuardLaunch.cjs');
const { int32 } = require('./processChildGuardSignals.cjs');

function createLaunchBridge(admitOperation, attachChild, handles) {
  let pending;
  let nativeOptions;

  function enterLaunch(options, forward) {
    if (!pending || options?.file !== pending.executable) return forward();
    pending = undefined;
    nativeOptions = options;
    try {
      return forward();
    } finally {
      nativeOptions = undefined;
    }
  }

  function consumeLaunch(options) {
    if (!nativeOptions || nativeOptions !== options) return false;
    nativeOptions = undefined;
    return true;
  }

  function launchOwned(operation, file, args, options, token, done) {
    const { target, argv, prepared, executable } = prepareLaunch(operation, file, args, options);
    const detached = prepared.detached === true;
    const admission = admitOperation({ operation, target, detached, token });
    let child;
    pending = { executable };
    try {
      if (operation === 'fork') child = fork(target, argv, prepared);
      else if (done) child = execFile(target, argv, prepared, done);
      else child = spawn(target, argv, prepared);
    } finally {
      pending = undefined;
    }
    const handle = child._handle;
    if (handle) handles.set(child, { handle, pid: child.pid, detached });
    attachChild(admission, child);
    return child;
  }

  const spawnOwned = (file, args, options, token) => launchOwned('spawn', file, args, options, token);
  const forkOwned = (file, args, options, token) => launchOwned('fork', file, args, options, token);

  const execFileOwned = (file, args, options, token, done) =>
    launchOwned('spawn', file, args, options, token, done);

  return { enterLaunch, consumeLaunch, spawnOwned, forkOwned, execFileOwned };
}

function createSyncBridge(admitOperation) {
  let syncPermit;

  function syncOwned(file, args, options, token, call) {
    const { target, argv, prepared } = prepareLaunch('spawnSync', file, args, options);
    const { timeout, killSignal } = prepared;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || killSignal !== 'SIGKILL') {
      throw new TypeError('Owned synchronous spawn requires a positive timeout and SIGKILL');
    }
    admitOperation({ operation: 'spawnSync', target, token });
    const nativeArgs = [target, ...argv];
    syncPermit = { target, nativeArgs, timeout };
    try {
      return call(argv, prepared);
    } finally {
      syncPermit = undefined;
    }
  }

  function consumeSync(options) {
    const permit = syncPermit;
    if (!permit || options?.file !== permit.target || options.timeout !== permit.timeout ||
        options.killSignal !== constants.signals.SIGKILL || options.args?.length !== permit.nativeArgs.length ||
        !permit.nativeArgs.every((arg, index) => options.args[index] === arg) || syncPermit !== permit) return false;
    syncPermit = undefined;
    return true;
  }

  return { syncOwned, consumeSync };
}

function createSignalCommands({ deny, signalHandle, effectiveHandleSignal, debugProcess, signalPid },
  admitOperation, handles) {
  function killOwned(child, signal) {
    const delivery = int32(signal);
    const record = handles.get(child);
    if (!record || child._handle !== record.handle) deny('handleKill', '<unowned handle>');
    admitOperation({ operation: 'handleKill', target: record.pid, signal: effectiveHandleSignal(delivery), child });
    if (child._handle !== record.handle) deny('handleKill', record.pid);
    return signalHandle(record.handle, delivery);
  }

  function debugOwned(child) {
    const record = handles.get(child);
    if (!record || !Number.isInteger(record.pid) || record.pid <= 0) deny('debug', '<unowned PID>');
    admitOperation({ operation: 'debug', target: record.pid });
    if (child._handle !== record.handle || signalHandle(record.handle, 0) !== 0) deny('debug', record.pid);
    return debugProcess(record.pid);
  }

  function pidOwned(pid, signal, child) {
    const target = int32(pid);
    const delivery = int32(signal);
    if (target < 0) {
      const record = handles.get(child);
      if (!record?.detached || target !== -record.pid) deny('pidKill', target);
    } else if (target === 0) {
      deny('pidKill', target);
    }
    admitOperation({ operation: 'pidKill', target, signal: delivery, child });
    return signalPid(target, delivery);
  }

  const commands = { killOwned, pidOwned };
  if (debugProcess) commands.debugOwned = debugOwned;
  return commands;
}

function createBridge(signals) {
  let owner;
  const handles = new WeakMap();
  const { deny } = signals;

  function registerOwner(admit, attach) {
    if (owner) throw new Error('Test child owner is already registered');
    if (typeof admit !== 'function' || typeof attach !== 'function') {
      throw new TypeError('Test child owner requires admit and attach callbacks');
    }
    owner = Object.freeze({ admit: Object.freeze(admit), attach: Object.freeze(attach) });
  }

  function admitOperation(request) {
    const admission = owner?.admit(Object.freeze(request));
    if (!admission || typeof admission.then === 'function') deny(request.operation, request.target);
    return admission;
  }

  function attachChild(admission, child) {
    owner.attach(admission, child);
  }

  const { enterLaunch, consumeLaunch, spawnOwned, forkOwned, execFileOwned } =
    createLaunchBridge(admitOperation, attachChild, handles);
  const { syncOwned, consumeSync } = createSyncBridge(admitOperation);
  const signalCommands = createSignalCommands(signals, admitOperation, handles);
  const commands = { registerOwner, spawnOwned, forkOwned, execFileOwned, syncOwned, ...signalCommands };
  return { enterLaunch, consumeLaunch, consumeSync, commands };
}

module.exports = { createBridge };
