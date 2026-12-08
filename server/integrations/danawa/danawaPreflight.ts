import { appendFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { DiscoveredProductPage } from "../../domain/discoveredProduct.js";
import type {
  HistoricalPriceCollection,
  HistoricalPriceCollector,
} from "../../domain/historicalPrice.js";
import { consoleLogger } from "../../logging/logger.js";
import { DANAWA_GPU_CATEGORY } from "./danawaCategory.js";
import { DanawaIntegrationError } from "./danawaErrors.js";
import { DanawaHistoricalPriceCollector } from "./danawaHistoricalPriceCollector.js";
import { DanawaPriceHistoryClient } from "./danawaPriceHistoryClient.js";
import { DanawaProductListClient } from "./danawaProductListClient.js";
import { DanawaRequestPolicy } from "./danawaRequestPolicy.js";

type Endpoint = "PRODUCT_LIST" | "PRICE_HISTORY";
export type DanawaPreflightTarget = Endpoint | "ALL";

interface PreflightOptions {
  workflow: string;
  target: DanawaPreflightTarget;
  requestDelayMs: number;
  timeoutMs: number;
  listCount?: number;
  diagnostic?: boolean;
}

interface PrefetchedHistory {
  productId: string;
  collection: HistoricalPriceCollection;
}

interface PreflightResponses {
  productPage?: DiscoveredProductPage;
  history?: PrefetchedHistory;
}

const HISTORY_PROBE_PRODUCT = "89732453";
const restrictedStatuses = [401, 403, 429];

function describeFailure(error: unknown): string {
  const typed = error instanceof DanawaIntegrationError ? error : undefined;
  if (typed?.status !== undefined) return "HTTP";

  // Undici wraps network failures, and an error cause may be a plain object.
  let current = error;
  for (let depth = 0; depth < 5; depth++) {
    if (typeof current !== "object" || current === null) break;
    if (
      "name" in current &&
      ["TimeoutError", "AbortError"].includes(String(current.name))
    )
      return "TIMEOUT";
    const code = "code" in current ? current.code : undefined;
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "DNS";
    if (typeof code === "string") {
      if (
        /^(?:ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_)/.test(
          code
        )
      )
        return "TLS";
      if (code === "ETIMEDOUT" || code.endsWith("_TIMEOUT")) return "TIMEOUT";
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return typed && typed.stage !== "HTTP" ? typed.stage : "NETWORK";
}

export async function runDanawaPreflight({
  workflow,
  target,
  requestDelayMs,
  timeoutMs,
  listCount = 100,
  diagnostic = false,
}: PreflightOptions): Promise<PreflightResponses | undefined> {
  const startedAt = new Date().toISOString();
  const context = { workflow, target, startedAt };
  consoleLogger.info("Danawa preflight started", {
    ...context,
    status: "PREFLIGHT_STARTED",
  });

  let httpStatus: number | undefined;
  let contentType: string | undefined;
  let requestStartedAt = 0;
  const policy = new DanawaRequestPolicy({
    requestDelayMs,
    timeoutMs,
    retryCount: 0,
    retryBackoffMs: 0,
    fetchFunction: async (url, init) => {
      requestStartedAt = Date.now();
      const response = await fetch(url, { ...init, redirect: "manual" });
      httpStatus = response.status;
      const mime = response.headers.get("content-type")?.split(";")[0]?.trim();
      if (mime && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mime))
        contentType = mime;
      if (!response.ok) await response.body?.cancel().catch(() => {});
      return response;
    },
  });
  const endpoints: Endpoint[] =
    target === "ALL" ? ["PRODUCT_LIST", "PRICE_HISTORY"] : [target];
  const responses: PreflightResponses = {};
  const rows: string[] = [];
  let failed = false;

  for (const endpoint of endpoints) {
    const probeStartedAt = Date.now();
    httpStatus = undefined;
    contentType = undefined;
    let availability: string | undefined;
    let failureType: string | undefined;

    try {
      if (endpoint === "PRODUCT_LIST") {
        const page = await new DanawaProductListClient(
          policy,
          listCount
        ).fetchPage(DANAWA_GPU_CATEGORY, 1);
        if (
          page.products.length === 0 ||
          page.products.some((product) => {
            const url = new URL(product.sourceUrl);
            return (
              !product.category
                .split("_")
                .some((part) => part.trim() === "그래픽카드") ||
              url.origin !== "https://prod.danawa.com" ||
              url.searchParams.get("pcode") !== product.externalProductId
            );
          })
        ) {
          throw new DanawaIntegrationError(
            "Unexpected Danawa GPU list",
            "PARSE"
          );
        }
        responses.productPage = page;
      } else {
        const productId = diagnostic
          ? HISTORY_PROBE_PRODUCT
          : (responses.productPage?.products[0]?.externalProductId ??
            HISTORY_PROBE_PRODUCT);
        const collection = await new DanawaHistoricalPriceCollector(
          new DanawaPriceHistoryClient({ requestPolicy: policy, timeoutMs }),
          { warn: () => {} }
        ).collect(productId);
        responses.history = { productId, collection };
        availability = collection.availability;
      }
    } catch (error) {
      failed = true;
      failureType = describeFailure(error);
    }

    const elapsedMs = Date.now() - Math.max(probeStartedAt, requestStartedAt);
    const result = {
      ...context,
      endpoint,
      httpStatus,
      contentType,
      elapsedMs,
      responseValid: !failureType,
      availability,
      failureType,
    };
    if (failureType)
      consoleLogger.error("Danawa preflight probe failed", result);
    else consoleLogger.info("Danawa preflight probe succeeded", result);
    rows.push(
      `| ${endpoint} | ${httpStatus ?? "—"} | ${contentType ?? "—"} | ${failureType ?? availability ?? "VALID"} | ${elapsedMs} |`
    );

    if (
      failureType &&
      (!diagnostic || restrictedStatuses.includes(httpStatus ?? 0))
    )
      break;
  }

  // The collection uses its regular policy. Keep the configured gap across the
  // handoff as well, even when the probe responded immediately.
  if (!failed && !diagnostic) {
    const remainingDelay = requestStartedAt + requestDelayMs - Date.now();
    if (remainingDelay > 0) await sleep(remainingDelay);
  }

  const status = failed ? "PREFLIGHT_FAILED" : "PREFLIGHT_SUCCEEDED";
  const collectionWillRun = !failed && !diagnostic;
  const report = {
    ...context,
    status,
    finishedAt: new Date().toISOString(),
    collectionWillRun,
    dataChangedByPreflight: false,
  };
  if (failed) consoleLogger.error("Danawa preflight failed", report);
  else consoleLogger.info("Danawa preflight succeeded", report);
  if (failed && !diagnostic) {
    consoleLogger.warn("Danawa collection skipped", {
      ...report,
      status: "COLLECTION_SKIPPED",
    });
  }

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    try {
      await appendFile(
        summaryPath,
        [
          "## Danawa Connectivity Preflight",
          "",
          `- ${workflow} · ${target} · ${status}`,
          `- ${startedAt} → ${report.finishedAt}`,
          `- Collection will run: ${collectionWillRun}. Data changed by preflight: false.`,
          "",
          "| Endpoint | HTTP | Content-Type | Validation | Elapsed (ms) |",
          "| --- | --- | --- | --- | ---: |",
          ...rows,
          "",
          "",
        ].join("\n"),
        "utf8"
      );
    } catch {
      consoleLogger.warn(
        "Danawa preflight Actions summary could not be written",
        context
      );
    }
  }
  return failed ? undefined : responses;
}

export function reuseDanawaPreflightPage(
  client: DanawaProductListClient,
  initialPage: DiscoveredProductPage | undefined
): Pick<DanawaProductListClient, "fetchPage"> {
  return {
    async fetchPage(category, page, keyword, signal) {
      signal?.throwIfAborted();
      if (
        initialPage?.page === page &&
        category === DANAWA_GPU_CATEGORY &&
        !keyword
      ) {
        const cached = initialPage;
        initialPage = undefined;
        return cached;
      }
      return client.fetchPage(category, page, keyword, signal);
    },
  };
}

export function reuseDanawaPreflightHistory(
  collector: HistoricalPriceCollector,
  initialHistory: PrefetchedHistory | undefined
): HistoricalPriceCollector {
  return {
    async collect(productId) {
      if (initialHistory?.productId === productId) {
        const { collection } = initialHistory;
        initialHistory = undefined;
        return collection;
      }
      return collector.collect(productId);
    },
  };
}
