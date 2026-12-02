import type { HistoricalPriceCollector } from "../domain/historicalPrice";
import { koreaYearMonth } from "../domain/priceCalendar.js";
import {
  completedHistoricalCollection,
  collectionFailure,
} from "../domain/priceCollection";
import type { PriceHistoryRepository } from "../repositories/priceHistoryRepository";
import type { Logger } from "../logging/logger";
import { DanawaIntegrationError } from "../integrations/danawa/danawaErrors";

const MAX_CONSECUTIVE_HTTP_FAILURES = 5;

export interface RefreshProduct {
  product_id: string;
  external_product_id: string;
}

export async function refreshWeeklyPrices(
  products: RefreshProduct[],
  collector: HistoricalPriceCollector,
  repository: Pick<
    PriceHistoryRepository,
    "saveMonthlyPrices" | "recordStatus"
  >,
  logger: Logger,
  now = new Date()
) {
  const currentMonth = koreaYearMonth(now);
  const totalProducts = new Set(products.map(product => product.product_id)).size;
  const summary = {
    totalProducts,
    unprocessed: 0,
    aborted: false,
    abortReason: null as string | null,
    processed: 0,
    successful: 0,
    failed: 0,
    noSourceData: 0,
    insufficientHistory: 0,
    inserted: 0,
    updated: 0,
    skipped: 0,
    currentMonth,
  };
  const seen = new Set<string>();
  let consecutiveHttpFailures = 0;
  for (const product of products) {
    if (seen.has(product.product_id)) continue;
    seen.add(product.product_id);
    summary.processed++;
    let collection;
    try {
      collection = await collector.collect(product.external_product_id);
      consecutiveHttpFailures = 0;
    } catch (error) {
      summary.failed++;
      const httpFailure =
        error instanceof DanawaIntegrationError && error.stage === "HTTP";
      const httpStatus = httpFailure ? error.status : undefined;
      consecutiveHttpFailures = httpFailure ? consecutiveHttpFailures + 1 : 0;
      await repository.recordStatus(product.product_id, {
        status: "COLLECTION_FAILED",
        reason: collectionFailure(error),
        checkedAt: new Date().toISOString(),
      });
      logger.warn("Weekly Danawa product failed", {
        externalProductId: product.external_product_id,
        exceptionType: error instanceof Error ? error.name : typeof error,
        failureStage: collectionFailure(error),
        httpStatus,
        consecutiveHttpFailures,
      });
      // Explicit access/rate restrictions must not trigger another product request.
      // Other repeated HTTP failures indicate a likely source-wide outage.
      if (
        (httpStatus !== undefined && [401, 403, 429].includes(httpStatus)) ||
        consecutiveHttpFailures >= MAX_CONSECUTIVE_HTTP_FAILURES
      ) {
        summary.aborted = true;
        summary.abortReason =
          httpStatus !== undefined && [401, 403, 429].includes(httpStatus)
            ? "SOURCE_ACCESS_OR_RATE_LIMIT"
            : "CONSECUTIVE_HTTP_FAILURES";
        logger.error("Weekly Danawa stopped after source failures", {
          reason: summary.abortReason,
          httpStatus,
          consecutiveHttpFailures,
          processed: summary.processed,
          unprocessed: totalProducts - summary.processed,
        });
        break;
      }
      continue;
    }
    const resultStatus = completedHistoricalCollection(collection, now);
    // A persistence failure is fatal: do not keep calling Danawa with a broken DB.
    const result = await repository.saveMonthlyPrices(
      product.product_id,
      "DANAWA",
      resultStatus.prices
    );
    await repository.recordStatus(product.product_id, {
      ...resultStatus,
      checkedAt: new Date().toISOString(),
    });
    if (resultStatus.status === "COLLECTION_FAILED") summary.failed++;
    else summary.successful++;
    if (resultStatus.status === "NO_SOURCE_DATA") summary.noSourceData++;
    if (resultStatus.status === "INSUFFICIENT_HISTORY")
      summary.insufficientHistory++;
    summary.inserted += result.insertedCount;
    summary.updated += result.updatedCount;
    summary.skipped += result.skippedCount;
    if (summary.processed % 30 === 0)
      logger.info("Weekly Danawa progress", { ...summary });
  }
  summary.unprocessed = totalProducts - summary.processed;
  logger.info("Weekly Danawa completed", { ...summary });
  return summary;
}
