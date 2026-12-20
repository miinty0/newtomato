'use strict';

// Numeric Fanqie scores, shared by browser tabs on the same origin. N/A is
// deliberately session-only: an unrated book can acquire a score at any time.
const FQ_SCORE_CACHE_TTL_MS = 100 * 60 * 60 * 1000;
const FQ_SCORE_CACHE_DB = 'newtomato-score-cache';
const FQ_SCORE_CACHE_STORE = 'scores';

class FqPersistentScoreCache extends Map {
  constructor({
    indexedDB = globalThis.indexedDB,
    now = () => Date.now(),
    channelFactory = typeof globalThis.BroadcastChannel === 'function'
      ? name => new globalThis.BroadcastChannel(name) : null,
    onExternalScore = () => {},
    onError = error => console.warn('[Score cache]', error),
  } = {}) {
    super();
    this.timestamps = new Map();
    this.now = now;
    this.onExternalScore = onExternalScore;
    this.onError = onError;
    this.pending = new Set();
    this.dbReady = this.open(indexedDB).catch(error => {
      this.onError(error);
      return null;
    });
    this.ready = this.dbReady.then(db => db && this.load(db)).catch(error => {
      this.onError(error);
    });
    this.channel = null;
    if (channelFactory) {
      try {
        this.channel = channelFactory(FQ_SCORE_CACHE_DB);
        this.channel.onmessage = event => this.accept(event.data, true);
      } catch (error) {
        this.onError(error);
      }
    }
  }

  static numeric(id, score) {
    return /^\d{15,22}$/.test(String(id)) &&
      /^\d+(?:\.\d+)?$/.test(String(score)) &&
      Number(score) <= 10;
  }

  valid(record) {
    const age = this.now() - record?.fetchedAt;
    return FqPersistentScoreCache.numeric(record?.id, record?.score) &&
      Number.isFinite(record?.fetchedAt) && age >= 0 && age < FQ_SCORE_CACHE_TTL_MS;
  }

  open(indexedDB) {
    if (!indexedDB) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(FQ_SCORE_CACHE_DB, 1);
      let blocked = false;
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(FQ_SCORE_CACHE_STORE)) {
          db.createObjectStore(FQ_SCORE_CACHE_STORE, {keyPath:'id'});
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) { db.close(); return; }
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => { blocked = true; reject(new Error('IndexedDB bị khóa')); };
    });
  }

  load(db) {
    // Cleanup and read in one transaction so an expired row cannot delete a
    // score that another browser tab has already refreshed.
    return new Promise((resolve, reject) => {
      const tx = db.transaction(FQ_SCORE_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(FQ_SCORE_CACHE_STORE);
      // Bulk read is much faster than walking an IndexedDB cursor for thousands of scores.
      const read = store.getAll();
      read.onsuccess = () => {
        for (const record of read.result) {
          if (this.valid(record)) this.accept(record, false);
          else store.delete(record.id);
        }
      };
      tx.oncomplete = resolve;
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('Không đọc được cache score'));
    });
  }

  accept(record, external) {
    if (!this.valid(record)) return false;
    const id = String(record.id);
    if ((this.timestamps.get(id) ?? -Infinity) >= record.fetchedAt) return false;
    const score = String(record.score);
    super.set(id, score);
    this.timestamps.set(id, record.fetchedAt);
    if (external) {
      try { this.onExternalScore(id, score); } catch (error) { this.onError(error); }
    }
    return true;
  }

  expire(id) {
    const t = this.timestamps.get(id);
    if (t != null && (this.now() - t >= FQ_SCORE_CACHE_TTL_MS || this.now() < t)) {
      this.timestamps.delete(id);
      super.delete(id);
    }
  }
  has(id) { id = String(id); this.expire(id); return super.has(id); }
  get(id) { id = String(id); this.expire(id); return super.get(id); }

  set(id, score) {
    id = String(id);
    score = String(score);
    super.set(id, score);
    if (!FqPersistentScoreCache.numeric(id, score)) {
      this.timestamps.delete(id);
      return this;
    }
    const record = {id, score, fetchedAt: this.now()};
    this.timestamps.set(id, record.fetchedAt);
    const task = this.dbReady.then(db => db && this.save(db, record)).catch(error => {
      this.onError(error); // Never make a successful API request fail due to local storage.
    });
    this.pending.add(task);
    task.finally(() => this.pending.delete(task));
    return this;
  }

  save(db, record) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(FQ_SCORE_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(FQ_SCORE_CACHE_STORE);
      const read = store.get(record.id);
      let saved = false;
      read.onsuccess = () => {
        const previous = read.result;
        if (!previous || !this.valid(previous) || previous.fetchedAt <= record.fetchedAt) {
          store.put(record);
          saved = true;
        } else {
          this.accept(previous, true);
        }
      };
      tx.oncomplete = () => {
        if (saved && this.channel) {
          try { this.channel.postMessage(record); } catch (error) { this.onError(error); }
        }
        resolve();
      };
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('Không lưu được cache score'));
    });
  }

  async flush() { await Promise.all([...this.pending]); }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {FqPersistentScoreCache, FQ_SCORE_CACHE_TTL_MS};
}
