import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // DB-Tests teilen sich eine Datenbank: nicht parallel ausführen.
    fileParallelism: false,
  },
});
