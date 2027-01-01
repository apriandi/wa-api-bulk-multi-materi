'use strict';

function createOfflineMessageBatcher({
  delayMs = 1800,
  onMessage,
  onError = (error, phone) => console.error(`[WA OFFLINE MESSAGE ERROR] ${phone}: ${error.message}`)
} = {}) {
  if (typeof onMessage !== 'function') {
    throw new TypeError('onMessage harus berupa fungsi.');
  }
  if (typeof onError !== 'function') {
    throw new TypeError('onError harus berupa fungsi.');
  }

  const pending = new Map();

  function dispatch(key, entry, force = false) {
    pending.delete(key);
    if (!entry.message) return;
    try {
      Promise.resolve(onMessage(entry.message, force)).catch((error) => onError(error, key));
    } catch (error) {
      onError(error, key);
    }
  }

  function enqueue(phone, message) {
    const key = String(phone || '').trim();
    if (!key) return false;

    let entry = pending.get(key);
    if (!entry && !message) return false;
    if (!entry) {
      entry = { message: null, timer: null };
      pending.set(key, entry);
    }

    if (message) entry.message = message;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      dispatch(key, entry);
    }, Math.max(0, Number(delayMs) || 0));
    return true;
  }

  function has(phone) {
    return pending.has(String(phone || '').trim());
  }

  function clear() {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
  }

  function flushAll() {
    const queued = Array.from(pending.entries());
    for (const [key, entry] of queued) {
      clearTimeout(entry.timer);
      dispatch(key, entry, true);
    }
  }

  return { enqueue, has, clear, flushAll };
}

module.exports = { createOfflineMessageBatcher };
