import { describe, expect, it, vi } from "vitest";
import { refreshWeeklyPrices } from "./weeklyPriceRefresh";
import { DanawaIntegrationError } from "../integrations/danawa/danawaErrors";
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const products = [
  { product_id: "1", external_product_id: "1" },
  { product_id: "2", external_product_id: "2" },
];
describe("weekly refresh", () => {
  it("treats confirmed source absence and current-month-only data as successful checks, not failures", async () => {
    const recordStatus = vi.fn();
    const saveMonthlyPrices = vi.fn(async () => ({
      insertedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
    }));
    const summary = await refreshWeeklyPrices(
      [...products, products[0]],
      {
        collect: async id => ({
          prices:
            id === "1"
              ? []
              : [
                  {
                    price: 100,
                    priceYearMonth: "2026-10",
                    granularity: "MONTH",
                    sourceType: "HISTORICAL_IMPORT",
                  },
                ],
          receivedCount: id === "1" ? 0 : 1,
          invalidCount: 0,
          selectedPeriod: 24,
          ...(id === "1" ? { availability: "NO_SOURCE_DATA" as const } : {}),
        }),
      },
      { recordStatus, saveMonthlyPrices },
      logger,
      new Date("2026-10-20T00:00:00Z")
    );
    expect(summary).toMatchObject({
      processed: 2,
      successful: 2,
      failed: 0,
      noSourceData: 1,
      insufficientHistory: 1,
    });
    expect(recordStatus).toHaveBeenCalledWith(
      "1",
      expect.objectContaining({ status: "NO_SOURCE_DATA" })
    );
    expect(recordStatus).toHaveBeenCalledWith(
      "2",
      expect.objectContaining({ status: "INSUFFICIENT_HISTORY" })
    );
    expect(
      saveMonthlyPrices.mock.calls.every(call => call[2].length === 0)
    ).toBe(true);
  });
  it("isolates an HTTP failure and persists only completed months", async () => {
    const saveMonthlyPrices = vi.fn(async () => ({
      insertedCount: 1,
      updatedCount: 0,
      skippedCount: 0,
    }));
    const collect = vi.fn(async (id: string) => {
      if (id === "1") throw new Error("HTTP 503");
      return {
        prices: ["2026-09", "2026-10", "2026-11"].map(priceYearMonth => ({
          priceYearMonth,
          price: 100,
          granularity: "MONTH" as const,
          sourceType: "HISTORICAL_IMPORT" as const,
        })),
        receivedCount: 3,
        invalidCount: 0,
        selectedPeriod: 24 as const,
      };
    });
    const summary = await refreshWeeklyPrices(
      products,
      { collect },
      { saveMonthlyPrices, recordStatus: vi.fn() },
      logger,
      new Date("2026-10-14T00:00:00Z")
    );
    expect(summary).toMatchObject({
      processed: 2,
      failed: 1,
      successful: 1,
      inserted: 1,
    });
    expect(saveMonthlyPrices.mock.calls[0]).toEqual([
      "2",
      "DANAWA",
      [
        {
          priceYearMonth: "2026-09",
          price: 100,
          granularity: "MONTH",
          sourceType: "HISTORICAL_IMPORT",
        },
      ],
    ]);
  });
  it.each([401, 403, 429])("stops immediately on HTTP %i without marking unattempted products failed", async status => {
    const collect = vi.fn(async () => {
      throw new DanawaIntegrationError("HTTP failure", "HTTP", status);
    });
    const recordStatus = vi.fn();
    const saveMonthlyPrices = vi.fn();
    const summary = await refreshWeeklyPrices(
      [...products, products[0]],
      { collect },
      { recordStatus, saveMonthlyPrices },
      logger
    );
    expect(summary).toMatchObject({
      totalProducts: 2,
      processed: 1,
      failed: 1,
      successful: 0,
      unprocessed: 1,
      aborted: true,
      abortReason: "SOURCE_ACCESS_OR_RATE_LIMIT",
    });
    expect(collect).toHaveBeenCalledTimes(1);
    expect(recordStatus).toHaveBeenCalledTimes(1);
    expect(saveMonthlyPrices).not.toHaveBeenCalled();
  });

  it("stops after five consecutive HTTP failures and preserves unattempted statuses", async () => {
    const targets = Array.from({ length: 8 }, (_, index) => ({
      product_id: String(index),
      external_product_id: String(index),
    }));
    const collect = vi.fn(async () => {
      throw new DanawaIntegrationError("HTTP failure", "HTTP", 503);
    });
    const recordStatus = vi.fn();
    const saveMonthlyPrices = vi.fn();
    const summary = await refreshWeeklyPrices(
      targets,
      { collect },
      { recordStatus, saveMonthlyPrices },
      logger
    );
    expect(summary).toMatchObject({
      processed: 5,
      failed: 5,
      unprocessed: 3,
      aborted: true,
      abortReason: "CONSECUTIVE_HTTP_FAILURES",
    });
    expect(collect).toHaveBeenCalledTimes(5);
    expect(recordStatus).toHaveBeenCalledTimes(5);
    expect(saveMonthlyPrices).not.toHaveBeenCalled();
  });

  it("resets consecutive failures after a valid source response", async () => {
    const targets = Array.from({ length: 9 }, (_, index) => ({
      product_id: String(index),
      external_product_id: String(index),
    }));
    const collect = vi.fn(async (id: string) => {
      if (id !== "4")
        throw new DanawaIntegrationError("HTTP failure", "HTTP", 404);
      return {
        prices: [],
        receivedCount: 0,
        invalidCount: 0,
        selectedPeriod: 24 as const,
        availability: "NO_SOURCE_DATA" as const,
      };
    });
    const summary = await refreshWeeklyPrices(
      targets,
      { collect },
      {
        recordStatus: vi.fn(),
        saveMonthlyPrices: vi.fn(async () => ({
          insertedCount: 0,
          updatedCount: 0,
          skippedCount: 0,
        })),
      },
      logger
    );
    expect(summary).toMatchObject({
      processed: 9,
      successful: 1,
      failed: 8,
      unprocessed: 0,
      aborted: false,
    });
    expect(collect).toHaveBeenCalledTimes(9);
  });

  it("stops on database failure", async () => {
    const collect = vi.fn(async () => ({
      prices: [
        {
          priceYearMonth: "2026-09",
          price: 100,
          granularity: "MONTH" as const,
          sourceType: "HISTORICAL_IMPORT" as const,
        },
      ],
      receivedCount: 1,
      invalidCount: 0,
      selectedPeriod: 24 as const,
    }));
    await expect(
      refreshWeeklyPrices(
        products,
        { collect },
        {
          saveMonthlyPrices: async () => {
            throw new Error("DB down");
          },
          recordStatus: vi.fn(),
        },
        logger,
        new Date("2026-10-14T00:00:00Z")
      )
    ).rejects.toThrow("DB down");
    expect(collect).toHaveBeenCalledTimes(1);
  });
});
