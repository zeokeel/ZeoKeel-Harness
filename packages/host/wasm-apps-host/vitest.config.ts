import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts'],
    // 等待预算契约（desktop tests/wait-budget-contract.spec.ts）：包缺省 testTimeout 必须
    // ≥ 本包用到的最大等待预算（跨包口径 10s）；与 browser / cron 同取 30s。
    testTimeout: 30_000,
  },
})
