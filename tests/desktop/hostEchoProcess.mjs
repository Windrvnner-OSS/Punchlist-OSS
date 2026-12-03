// The fixture caller observes the replica on its own inherited IPC connection.
let client;
let observed;
let initial;
let pending;
let failure;
const events = [];
const notices = [];

export function echoRequest(connectHostView, bridge, kind, value) {
  if (kind === 'echo attach') {
    return new Promise((resolve, reject) => {
      client = connectHostView(bridge, {
        changed(replica) {
          observed = replica.snapshot;
          initial ??= observed;
          resolve(observed);
          if (pending?.matches(observed)) {
            pending.resolve(observed);
            pending = undefined;
          }
        },
        effect: (effect) => events.push(effect),
        failed(error) {
          failure = error;
          pending?.reject(error);
          pending = undefined;
          reject(error);
        },
      });
    });
  }
  if (kind === 'echo revision' || kind === 'echo epoch') {
    if (failure) return Promise.reject(failure);
    const matches = (snapshot) => kind === 'echo epoch' ? snapshot.epoch === value : snapshot.revision >= value;
    if (matches(observed)) return Promise.resolve(observed);
    return new Promise((resolve, reject) => { pending = { matches, resolve, reject }; });
  }
  if (kind === 'echo identities') {
    return Promise.resolve(Object.entries(initial.view.buckets.questions).filter(([id, question]) =>
      id !== value && observed.view.buckets.questions[id] === question).length);
  }
  if (kind === 'echo first from') return Promise.resolve(bridge.firstChangeFrom());
  if (kind === 'echo notice') {
    notices.push(value);
    return Promise.resolve(null);
  }
  if (kind === 'echo notices') return Promise.resolve(notices.slice());
  if (kind === 'echo effects') return Promise.resolve(events.slice());
  client?.close();
  return Promise.resolve(null);
}
