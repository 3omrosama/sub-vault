import { createInitialSeedData } from '../data/seedData';
import { SubVaultDatabase } from '../types/subvault';

const STORAGE_KEY = 'subvault_db_v1';

/**
 * REST-ready repository interface.
 * Swap LocalStorageRepository with RestApiRepository when connecting to a backend API
 * without changing UI components or context logic.
 */
export interface ISubVaultRepository {
  loadDatabase(): SubVaultDatabase;
  saveDatabase(db: SubVaultDatabase): void;
  resetToDemo(): SubVaultDatabase;
  exportJson(db: SubVaultDatabase): string;
  parseBackupJson(raw: string): SubVaultDatabase;
}

class LocalStorageSubVaultRepository implements ISubVaultRepository {
  loadDatabase(): SubVaultDatabase {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        const seed = createInitialSeedData();
        this.saveDatabase(seed);
        return seed;
      }
      const parsed = JSON.parse(raw) as Partial<SubVaultDatabase>;
      const fallback = createInitialSeedData();
      // Merge safely so schema additions never break persisted sessions
      return {
        schemaVersion: parsed.schemaVersion ?? fallback.schemaVersion,
        subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : fallback.subscriptions,
        providers: Array.isArray(parsed.providers) ? parsed.providers : fallback.providers,
        categories: Array.isArray(parsed.categories) ? parsed.categories : fallback.categories,
        paymentMethods: Array.isArray(parsed.paymentMethods) ? parsed.paymentMethods : fallback.paymentMethods,
        paymentRecords: Array.isArray(parsed.paymentRecords) ? parsed.paymentRecords : fallback.paymentRecords,
        renewalEvents: Array.isArray(parsed.renewalEvents) ? parsed.renewalEvents : fallback.renewalEvents,
        readNotificationIds: Array.isArray(parsed.readNotificationIds) ? parsed.readNotificationIds : [],
        dismissedNotificationIds: Array.isArray(parsed.dismissedNotificationIds)
          ? parsed.dismissedNotificationIds
          : [],
        settings: {
          ...fallback.settings,
          ...(parsed.settings || {}),
          exchangeRates: {
            ...fallback.settings.exchangeRates,
            ...(parsed.settings?.exchangeRates || {}),
            ratesPerUSD: {
              ...fallback.settings.exchangeRates.ratesPerUSD,
              ...(parsed.settings?.exchangeRates?.ratesPerUSD || {}),
            },
          },
        },
      };
    } catch {
      const seed = createInitialSeedData();
      this.saveDatabase(seed);
      return seed;
    }
  }

  saveDatabase(db: SubVaultDatabase): void {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
    } catch (error) {
      console.error('SubVault storage persistence error:', error);
    }
  }

  resetToDemo(): SubVaultDatabase {
    const seed = createInitialSeedData();
    this.saveDatabase(seed);
    return seed;
  }

  exportJson(db: SubVaultDatabase): string {
    return JSON.stringify(db, null, 2);
  }

  parseBackupJson(raw: string): SubVaultDatabase {
    const parsed = JSON.parse(raw) as Partial<SubVaultDatabase>;
    if (!parsed || !Array.isArray(parsed.subscriptions) || !Array.isArray(parsed.providers)) {
      throw new Error('Invalid SubVault backup file format.');
    }
    const fallback = createInitialSeedData();
    const merged: SubVaultDatabase = {
      schemaVersion: parsed.schemaVersion ?? 1,
      subscriptions: parsed.subscriptions,
      providers: parsed.providers,
      categories: Array.isArray(parsed.categories) ? parsed.categories : fallback.categories,
      paymentMethods: Array.isArray(parsed.paymentMethods) ? parsed.paymentMethods : fallback.paymentMethods,
      paymentRecords: Array.isArray(parsed.paymentRecords) ? parsed.paymentRecords : [],
      renewalEvents: Array.isArray(parsed.renewalEvents) ? parsed.renewalEvents : [],
      readNotificationIds: Array.isArray(parsed.readNotificationIds) ? parsed.readNotificationIds : [],
      dismissedNotificationIds: Array.isArray(parsed.dismissedNotificationIds)
        ? parsed.dismissedNotificationIds
        : [],
      settings: {
        ...fallback.settings,
        ...(parsed.settings || {}),
        exchangeRates: {
          ...fallback.settings.exchangeRates,
          ...(parsed.settings?.exchangeRates || {}),
          ratesPerUSD: {
            ...fallback.settings.exchangeRates.ratesPerUSD,
            ...(parsed.settings?.exchangeRates?.ratesPerUSD || {}),
          },
        },
      },
    };
    this.saveDatabase(merged);
    return merged;
  }
}

export const subVaultRepository: ISubVaultRepository = new LocalStorageSubVaultRepository();
