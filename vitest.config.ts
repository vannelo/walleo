import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Los tests comparten la base de datos de prueba: se ejecutan en serie
    // para que los asserts de balances no interfieran entre archivos.
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://walleo:walleo@localhost:5434/walleo_test',
      JWT_SECRET: 'test-secret',
    },
    testTimeout: 15000,
  },
});
