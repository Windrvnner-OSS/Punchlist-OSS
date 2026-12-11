'use strict';

const { spawn } = require('node:child_process');
const { signals } = require('node:os').constants;
const { int32 } = require('./processChildGuardSignals.cjs');

function createBridge({ deny, signalHandle, effectiveHandleSignal, debugProcess }) {
  let owner;
  let pendingFile;
  const handles = new WeakMap();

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

  function consumeLaunch(file) {
    if (pendingFile === undefined || file !== pendingFile) return false;
    pendingFile = undefined;
    return true;
  }

  function attachChild(admission, child) {
    const handle = child._handle;
    try {
      owner.attach(admission, child);
    } catch (error) {
      // Keep access to the original live handle if the checkpoint's bootstrap fails to attach.
      if (handle && child.pid !== undefined) {
        const result = signalHandle(handle, signals.SIGKILL);
        if (result) throw new Error(`Test child attach failed and cleanup returned ${result}`, { cause: error });
      }
      throw error;
    }
    if (handle) handles.set(child, { handle, pid: child.pid });
  }

  function spawnOwned(file, args) {
    if (typeof file !== 'string' || !Array.isArray(args)) throw new TypeError('spawnOwned requires a file and args');
    const prepared = Array.from(args);
    if (prepared.some((argument) => typeof argument !== 'string')) throw new TypeError('Expected string arguments');
    const admission = admitOperation({ operation: 'spawn', target: file });
    let child;
    pendingFile = file;
    try {
      child = spawn(file, prepared);
    } finally {
      pendingFile = undefined;
    }
    attachChild(admission, child);
    return child;
  }

  function killOwned(child, signal) {
    const delivery = int32(signal);
    const record = handles.get(child);
    if (!record || child._handle !== record.handle) deny('handleKill', '<unowned handle>');
    admitOperation({ operation: 'handleKill', target: record.pid, signal: effectiveHandleSignal(delivery) });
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

  const commands = { registerOwner, spawnOwned, killOwned };
  if (debugProcess) commands.debugOwned = debugOwned;
  return { consumeLaunch, commands };
}

module.exports = { createBridge };
