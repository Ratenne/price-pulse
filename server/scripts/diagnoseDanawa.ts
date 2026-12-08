import { consoleLogger } from "../logging/logger.js";
import { runDanawaPreflight } from "../integrations/danawa/danawaPreflight.js";

async function main() {
  const target = process.argv[2] ?? "ALL";
  if (
    target !== "PRODUCT_LIST" &&
    target !== "PRICE_HISTORY" &&
    target !== "ALL"
  ) {
    consoleLogger.error(
      "Usage: diagnoseDanawa.ts [PRODUCT_LIST|PRICE_HISTORY|ALL]"
    );
    process.exitCode = 1;
    return;
  }
  const result = await runDanawaPreflight({
    workflow: "Diagnose Danawa Connectivity",
    target,
    requestDelayMs: 1_000,
    timeoutMs: 10_000,
    diagnostic: true,
  });
  if (!result) process.exitCode = 1;
}

void main().catch(() => {
  consoleLogger.error("Danawa diagnostic initialization failed");
  process.exitCode = 1;
});
