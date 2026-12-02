import { DANAWA_GPU_CATEGORY } from "../integrations/danawa/danawaCategory";
import { DanawaIntegrationError } from "../integrations/danawa/danawaErrors";
import { DanawaHistoricalPriceCollector } from "../integrations/danawa/danawaHistoricalPriceCollector";
import { DanawaPriceHistoryClient } from "../integrations/danawa/danawaPriceHistoryClient";
import { DanawaProductListClient } from "../integrations/danawa/danawaProductListClient";
import { DanawaRequestPolicy } from "../integrations/danawa/danawaRequestPolicy";
import { consoleLogger } from "../logging/logger";

async function main() {
  // Read-only probe: at most one request per endpoint, no DB and no retry.
  const policy = new DanawaRequestPolicy({
    requestDelayMs: 1000,
    retryCount: 0,
    retryBackoffMs: 0,
    timeoutMs: 10000,
  });
  const productId = "89732453";
  const probes = [
    {
      name: "PRICE_HISTORY",
      run: async () => {
        const result = await new DanawaHistoricalPriceCollector(
          new DanawaPriceHistoryClient({ requestPolicy: policy }),
          { warn: () => {} }
        ).collect(productId);
        return { priceCount: result.prices.length, receivedCount: result.receivedCount, invalidCount: result.invalidCount };
      },
    },
    {
      name: "PRODUCT_LIST",
      run: async () => {
        const result = await new DanawaProductListClient(policy, 100).fetchPage(DANAWA_GPU_CATEGORY, 1);
        return { productCount: result.products.length, totalPages: result.totalPages };
      },
    },
  ];
  for (const probe of probes) {
    try {
      consoleLogger.info("Danawa diagnostic succeeded", {
        probe: probe.name,
        ...(await probe.run()),
      });
    } catch (error) {
      const typed = error instanceof DanawaIntegrationError ? error : undefined;
      consoleLogger.error("Danawa diagnostic failed", {
        probe: probe.name,
        exceptionType: error instanceof Error ? error.name : typeof error,
        failureStage: typed?.stage,
        httpStatus: typed?.status,
      });
      process.exitCode = 1;
      if (typed?.status !== undefined && [401, 403, 429].includes(typed.status)) {
        consoleLogger.warn("Remaining Danawa diagnostic probes skipped due to source restriction");
        break;
      }
    }
  }
}

void main().catch(() => {
  consoleLogger.error("Danawa diagnostic initialization failed");
  process.exitCode = 1;
});
