// Run from a patched Rakazo checkout against an isolated rost_usage_smoke database.
export default {
  test: {
    include: ['packages/adapters/src/codex-usage.postgres.test.mjs'],
    testTimeout: 30000,
  },
};
