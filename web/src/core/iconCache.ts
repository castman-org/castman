/**
 * Lightweight IndexedDB cache for Android app icons (base64 data URLs)
 * to avoid re-transmitting icons over public TURN links on every session.
 */
const DB_NAME = "niocast_icons";
const STORE_NAME = "icons";

export class AppIconCache {
  private memory = new Map<string, string>();
  private dbPromise: Promise<IDBDatabase | null>;

  constructor() {
    this.dbPromise = this.openDb();
  }

  async get(pkg: string): Promise<string | null> {
    if (this.memory.has(pkg)) return this.memory.get(pkg)!;
    const db = await this.dbPromise;
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).get(pkg);
        req.onsuccess = () => {
          const val = typeof req.result === "string" ? req.result : null;
          if (val) this.memory.set(pkg, val);
          resolve(val);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async set(pkg: string, dataUrl: string): Promise<void> {
    this.memory.set(pkg, dataUrl);
    const db = await this.dbPromise;
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(dataUrl, pkg);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore(STORE_NAME);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
}
