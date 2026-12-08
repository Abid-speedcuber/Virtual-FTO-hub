export const CONNECTION_CHECK_MS = 30000;
export const CONNECTION_RETRY_MS = 1000;
export const CONNECTION_MAX_RETRY_MS = 5000;

// Recovery probes are read-only and independent of solve/result submission.
export class ConnectionRecovery {
  constructor({
    probe,
    connected,
    online = () => navigator.onLine,
    visible = () => !document.hidden,
    schedule = (fn, delay) => setTimeout(fn, delay),
    cancel = (timer) => clearTimeout(timer),
  }) {
    Object.assign(this, { probe, connected, online, visible, schedule, cancel });
    this.retry = CONNECTION_RETRY_MS;
    this.timer = null;
    this.running = null;
    this.stopped = false;
  }
  plan(delay) {
    this.cancel(this.timer);
    this.timer = this.stopped ? null : this.schedule(() => this.check(), delay);
  }
  changed(connected) {
    if (connected) this.retry = CONNECTION_RETRY_MS;
    // Probe immediately after a failure, even if the browser stayed "online".
    this.plan(connected ? CONNECTION_CHECK_MS : 0);
  }
  check() {
    if (this.stopped) return Promise.resolve();
    if (this.running) return this.running;
    this.cancel(this.timer);
    this.timer = null;
    if (!this.online() || !this.visible()) return Promise.resolve();
    const request = Promise.resolve()
      .then(() => this.probe())
      .catch(() => {}) // The request layer owns confirmed connectivity state.
      .finally(() => {
        this.running = null;
        const healthy = this.connected() === true;
        this.plan(healthy ? CONNECTION_CHECK_MS : this.retry);
        this.retry = healthy
          ? CONNECTION_RETRY_MS
          : Math.min(this.retry * 2, CONNECTION_MAX_RETRY_MS);
      });
    this.running = request;
    return request;
  }
  stop() {
    this.stopped = true;
    this.cancel(this.timer);
    this.timer = null;
  }
}
