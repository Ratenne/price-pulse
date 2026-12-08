import { closeDatabasePool, getDatabasePool } from "../config/database";
import { createDanawaBulkBackfillConfig } from "../config/danawaBackfill";
import { DANAWA_GPU_CATEGORY } from "../integrations/danawa/danawaCategory";
import { DanawaHistoricalPriceCollector } from "../integrations/danawa/danawaHistoricalPriceCollector";
import { DanawaPriceHistoryClient } from "../integrations/danawa/danawaPriceHistoryClient";
import {
  reuseDanawaPreflightHistory,
  reuseDanawaPreflightPage,
  runDanawaPreflight,
} from "../integrations/danawa/danawaPreflight";
import { DanawaProductListClient } from "../integrations/danawa/danawaProductListClient";
import { DanawaRequestPolicy } from "../integrations/danawa/danawaRequestPolicy";
import { DanawaIntegrationError } from "../integrations/danawa/danawaErrors";
import { consoleLogger } from "../logging/logger";
import { PgPriceHistoryRepository } from "../repositories/priceHistoryRepository";
import { PgProductRepository } from "../repositories/productRepository";
import { PgLivePriceSnapshotRepository } from "../repositories/livePriceSnapshotRepository";
import {
  DanawaBulkBackfillService,
  danawaBulkBackfillExitCode,
} from "../services/danawaBulkBackfillService";

async function main(): Promise<void> {
  const config = createDanawaBulkBackfillConfig();
  const preflight = await runDanawaPreflight({
    workflow: "Discover Danawa Products",
    target: "ALL",
    listCount: config.listCount,
    requestDelayMs: config.requestDelayMs,
    timeoutMs: config.requestTimeoutMs,
  });
  if (!preflight) {
    process.exitCode = 1;
    return;
  }

  const policy = new DanawaRequestPolicy({
    requestDelayMs: config.requestDelayMs,
    retryCount: config.retryCount,
    retryBackoffMs: config.retryBackoffMs,
    timeoutMs: config.requestTimeoutMs,
  });
  const pool = getDatabasePool();
  const service = new DanawaBulkBackfillService(
    reuseDanawaPreflightPage(
      new DanawaProductListClient(policy, config.listCount),
      preflight.productPage
    ),
    new PgProductRepository(pool),
    reuseDanawaPreflightHistory(
      new DanawaHistoricalPriceCollector(
        new DanawaPriceHistoryClient({ requestPolicy: policy }),
        consoleLogger
      ),
      preflight.history
    ),
    new PgPriceHistoryRepository(pool),
    consoleLogger,
    config,
    new PgLivePriceSnapshotRepository(pool)
  );
  const summary = await service.run(DANAWA_GPU_CATEGORY);
  const exitCode = danawaBulkBackfillExitCode(summary);
  console.log(
    JSON.stringify({
      message: "Danawa bulk backfill completed",
      summary,
      executionStatus: exitCode === 0 ? "SUCCESS" : "FAILED",
      hasWarnings:
        summary.currentPriceFailures > 0 ||
        (summary.conflictingPrices ?? 0) > 0 ||
        (summary.incomparablePrices ?? 0) > 0,
    })
  );
  process.exitCode = exitCode;
}

main()
  .catch((error) => {
    console.error(
      JSON.stringify({
        message: "Danawa bulk backfill failed",
        exceptionType: error instanceof Error ? error.name : typeof error,
        ...(error instanceof DanawaIntegrationError
          ? { failureStage: error.stage, httpStatus: error.status }
          : {}),
      })
    );
    process.exitCode = 1;
  })
  .finally(closeDatabasePool);
