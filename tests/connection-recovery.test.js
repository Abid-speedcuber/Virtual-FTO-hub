import test from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionRecovery } from '../src/connection-recovery.js';
function setup({ online = true, visible = true } = {}) {
  let time = 0,
    serial = 0,
    healthy = false,
    available = false;
  const tasks = new Map(),
    calls = [];
  const recovery = new ConnectionRecovery({
    probe: async () => {
      calls.push(time);
      healthy = available;
      if (!available) throw Error('Failed to fetch');
    },
    connected: () => healthy,
    online: () => online,
    visible: () => visible,
    schedule: (fn, delay) => {
      const id = ++serial;
      tasks.set(id, { fn, at: time + delay });
      return id;
    },
    cancel: (id) => tasks.delete(id),
  });
  return {
    recovery,
    calls,
    tasks,
    available: (value) => {
      available = value;
    },
    online: (value) => {
      online = value;
    },
    visible: (value) => {
      visible = value;
    },
    tick: async (ms) => {
      time += ms;
      for (const [id, task] of [...tasks]) if (task.at <= time && tasks.delete(id)) await task.fn();
    },
  };
}
test('backend failures retry without a browser online event and recover without reloading', async () => {
  const s = setup();
  s.recovery.changed(false);
  await s.tick(0);
  await s.tick(1000);
  assert.deepEqual(s.calls, [0, 1000]);
  s.available(true);
  await s.tick(1999);
  assert.equal(s.calls.length, 2);
  await s.tick(1);
  assert.deepEqual(s.calls, [0, 1000, 3000]);
  await s.tick(29999);
  assert.equal(s.calls.length, 3);
  await s.tick(1);
  assert.equal(s.calls.length, 4);
});
test('outage retry delays back off only to five seconds', async () => {
  const s = setup();
  await s.recovery.check();
  for (const delay of [1000, 2000, 4000, 5000, 5000]) await s.tick(delay);
  assert.deepEqual(s.calls, [0, 1000, 3000, 7000, 12000, 17000]);
});
test('focus/visibility checks bypass the wait but do not probe while offline or hidden', async () => {
  const s = setup({ online: false });
  await s.recovery.check();
  assert.equal(s.calls.length, 0);
  s.online(true);
  s.visible(false);
  await s.recovery.check();
  assert.equal(s.calls.length, 0);
  s.visible(true);
  s.available(true);
  await s.recovery.check();
  assert.equal(s.calls.length, 1);
  await s.recovery.check();
  assert.equal(s.calls.length, 2);
});
test('overlapping recovery checks share one bounded request and stop prevents future probes', async () => {
  let complete,
    calls = 0;
  const s = setup();
  s.recovery.probe = () => {
    calls++;
    return new Promise((resolve) => {
      complete = resolve;
    });
  };
  const first = s.recovery.check();
  await Promise.resolve();
  assert.equal(s.recovery.check(), first);
  assert.equal(calls, 1);
  s.recovery.stop();
  complete();
  await first;
  assert.equal(s.tasks.size, 0);
  await s.recovery.check();
  assert.equal(calls, 1);
});
