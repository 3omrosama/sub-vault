import { customType } from 'drizzle-orm/pg-core';

/**
 * PostgreSQL case-insensitive text (`citext` extension).
 */
export const citext = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'citext';
  },
});

/**
 * PostgreSQL binary payload (`bytea`) for encrypted secret ciphertexts, IVs, and GCM auth tags.
 */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});
