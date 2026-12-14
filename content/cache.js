(function (globalScope) {
  'use strict';

  const DB_NAME = 'BiliQwenSubtitleCache';
  const DB_VERSION = 2;
  const STORE_ASR = 'asr_slices';
  const STORE_TRANS = 'trans_slices';
  const STORE_DANMAKU = 'danmaku_slices';

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_ASR)) {
          const asrStore = db.createObjectStore(STORE_ASR, { keyPath: 'key' });
          asrStore.createIndex('videoKey', 'videoKey', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_TRANS)) {
          const transStore = db.createObjectStore(STORE_TRANS, { keyPath: 'key' });
          transStore.createIndex('videoKey', 'videoKey', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_DANMAKU)) {
          const dmStore = db.createObjectStore(STORE_DANMAKU, { keyPath: 'key' });
          dmStore.createIndex('videoKey', 'videoKey', { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        db.onclose = () => { dbPromise = null; };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(req.error || new Error('IndexedDB 打开失败'));
      };
    });
    return dbPromise;
  }

  function idbGet(storeName, key) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const req = tx.objectStore(storeName).get(key);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
        })
    );
  }

  function idbPut(storeName, value) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          // A successful put can still be rolled back (e.g. storage quota).
          // Only a committed final slice may replace its recovery checkpoint.
          tx.objectStore(storeName).put(value);
          tx.oncomplete = () => resolve(true);
          tx.onabort = () => reject(tx.error);
        })
    );
  }

  function idbDelete(storeName, key) {
    return openDb().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onabort = () => reject(tx.error);
    }));
  }

  function idbDeleteByVideoKey(storeName, videoKey) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          const store = tx.objectStore(storeName);
          const idx = store.index('videoKey');
          const req = idx.openCursor(IDBKeyRange.only(videoKey));
          let count = 0;
          req.onsuccess = (e) => {
            const cursor = e.target.result;
            if (cursor) {
              cursor.delete();
              count++;
              cursor.continue();
            }
          };
          tx.oncomplete = () => resolve(count);
          tx.onerror = () => reject(tx.error);
        })
    );
  }

  function idbClearStore(storeName) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).clear();
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => reject(tx.error);
        })
    );
  }

  function idbCountStore(storeName) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const req = tx.objectStore(storeName).count();
          req.onsuccess = () => resolve(req.result || 0);
          req.onerror = () => reject(req.error);
        })
    );
  }

  globalScope.BiliQwenCache = {
    makeAsrKey(videoKey, asrSig, sliceIndex) {
      return `${videoKey}::asr::${asrSig}::${sliceIndex}`;
    },
    makeTransKey(videoKey, asrSig, transSig, sliceIndex) {
      return `${videoKey}::tr::${asrSig}::${transSig}::${sliceIndex}`;
    },
    makeDanmakuKey(videoKey, dmSig, sliceIndex) {
      return `${videoKey}::dm::${dmSig}::${sliceIndex}`;
    },
    getAsrSlice(key) {
      return idbGet(STORE_ASR, key).catch(() => null);
    },
    putAsrSlice(record) {
      return idbPut(STORE_ASR, Object.assign({ updatedAt: Date.now() }, record)).catch(() => false);
    },
    getTransSlice(key) {
      return idbGet(STORE_TRANS, key).catch(() => null);
    },
    putTransSlice(record) {
      return idbPut(STORE_TRANS, Object.assign({ updatedAt: Date.now() }, record)).catch(() => false);
    },
    deleteTransSlice(key) {
      return idbDelete(STORE_TRANS, key).catch(() => false);
    },
    getDanmakuSlice(key) {
      return idbGet(STORE_DANMAKU, key).catch(() => null);
    },
    putDanmakuSlice(record) {
      return idbPut(STORE_DANMAKU, Object.assign({ updatedAt: Date.now() }, record)).catch(() => false);
    },
    async clearVideoCache(videoKey) {
      const a = await idbDeleteByVideoKey(STORE_ASR, videoKey).catch(() => 0);
      const t = await idbDeleteByVideoKey(STORE_TRANS, videoKey).catch(() => 0);
      const d = await idbDeleteByVideoKey(STORE_DANMAKU, videoKey).catch(() => 0);
      return a + t + d;
    },
    async clearVideoTranslationCache(videoKey) {
      // A subtitle retranslation must not evict independent danmaku results.
      return idbDeleteByVideoKey(STORE_TRANS, videoKey).catch(() => 0);
    },
    async clearAll() {
      await idbClearStore(STORE_ASR).catch(() => {});
      await idbClearStore(STORE_TRANS).catch(() => {});
      await idbClearStore(STORE_DANMAKU).catch(() => {});
    },
    async getStats() {
      const [asrCount, transCount] = await Promise.all([
        idbCountStore(STORE_ASR).catch(() => 0),
        idbCountStore(STORE_TRANS).catch(() => 0)
      ]);
      return { asrCount, transCount };
    }
  };
})(window);
