'use strict';

class ConnectionRetry {
  constructor(maxAttempts = 20) {
    this.maxAttempts = Math.max(1, Math.floor(Number(maxAttempts) || 20));
    this.attempts = 0;
    this.exhausted = false;
  }

  recordFailure() {
    if (this.exhausted) {
      return { attempts: this.attempts, shouldRetry: false, exhausted: true };
    }

    this.attempts += 1;
    this.exhausted = this.attempts >= this.maxAttempts;
    return {
      attempts: this.attempts,
      shouldRetry: !this.exhausted,
      exhausted: this.exhausted
    };
  }

  reset() {
    this.attempts = 0;
    this.exhausted = false;
  }

  getState() {
    return { attempts: this.attempts, maxAttempts: this.maxAttempts, exhausted: this.exhausted };
  }
}

module.exports = ConnectionRetry;
