/**
 * Route-level code-split loader for the position upgrade event cache (#1939).
 *
 * The risk cache module is imported lazily with `await import()` on first use
 * so it stays out of the initial governance bundle. The import promise and the
 * constructed cache are memoised, and concurrent first calls share the same
 * promise. A failed import is cleared so a later call can retry.
 */
import type {
  PositionUpgradeEvent,
  PositionUpgradeEventCache,
  PositionUpgradeEventCacheMetrics,
  PositionUpgradeEventCacheOptions,
} from '../risk/position_upgrade_event/index';

export type PositionUpgradeEventRiskModule =
  typeof import('../risk/position_upgrade_event/index');

export type PositionUpgradeEventModuleImporter = () => Promise<PositionUpgradeEventRiskModule>;

const defaultImporter: PositionUpgradeEventModuleImporter = () =>
  import('../risk/position_upgrade_event/index');

export interface PositionUpgradeEventLoaderOptions {
  readonly importer?: PositionUpgradeEventModuleImporter;
  readonly cacheOptions?: PositionUpgradeEventCacheOptions;
}

export class PositionUpgradeEventLoader {
  private readonly importer: PositionUpgradeEventModuleImporter;
  private readonly cacheOptions: PositionUpgradeEventCacheOptions;
  private importPromise?: Promise<PositionUpgradeEventRiskModule>;
  private cachePromise?: Promise<PositionUpgradeEventCache>;
  private cache?: PositionUpgradeEventCache;

  constructor(options: PositionUpgradeEventLoaderOptions = {}) {
    this.importer = options.importer ?? defaultImporter;
    this.cacheOptions = options.cacheOptions ?? {};
  }

  /** Lazily imports the risk cache module; concurrent calls share one promise. */
  loadModule(): Promise<PositionUpgradeEventRiskModule> {
    if (!this.importPromise) {
      this.importPromise = this.importer().catch((error: unknown) => {
        this.importPromise = undefined;
        throw error;
      });
    }
    return this.importPromise;
  }

  /** Returns the memoised cache instance backed by the lazy module. */
  getCache(): Promise<PositionUpgradeEventCache> {
    if (this.cache) return Promise.resolve(this.cache);
    if (!this.cachePromise) {
      this.cachePromise = this.loadModule()
        .then((module) => {
          this.cache ??= new module.PositionUpgradeEventCache(this.cacheOptions);
          return this.cache;
        })
        .catch((error: unknown) => {
          this.cachePromise = undefined;
          throw error;
        });
    }
    return this.cachePromise;
  }

  async get(key: string): Promise<PositionUpgradeEvent | undefined> {
    const cache = await this.getCache();
    return cache.get(key);
  }

  async set(
    key: string,
    event: PositionUpgradeEvent,
    ttlSeconds?: number,
  ): Promise<PositionUpgradeEvent> {
    const cache = await this.getCache();
    return cache.set(key, event, ttlSeconds);
  }

  async getMetrics(): Promise<PositionUpgradeEventCacheMetrics> {
    const cache = await this.getCache();
    return cache.getMetrics();
  }
}

let defaultLoader: PositionUpgradeEventLoader | undefined;

export function getDefaultPositionUpgradeEventLoader(): PositionUpgradeEventLoader {
  defaultLoader ??= new PositionUpgradeEventLoader();
  return defaultLoader;
}

export function loadPositionUpgradeEventModule(): Promise<PositionUpgradeEventRiskModule> {
  return getDefaultPositionUpgradeEventLoader().loadModule();
}

export function getPositionUpgradeEventCache(): Promise<PositionUpgradeEventCache> {
  return getDefaultPositionUpgradeEventLoader().getCache();
}
