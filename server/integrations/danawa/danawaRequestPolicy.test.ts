import { describe, expect, it, vi } from "vitest";
import { DanawaRequestPolicy } from "./danawaRequestPolicy";

describe("Danawa request diagnostics", () => {
  it("reports terminal HTTP status without exposing request or response data", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fetchFunction = vi.fn(async () =>
        new Response("private response", {
          status: 403,
          headers: { "Content-Type": "text/html; charset=UTF-8" },
        })
      );
      const policy = new DanawaRequestPolicy({
        requestDelayMs: 0,
        retryCount: 2,
        retryBackoffMs: 1,
        timeoutMs: 1000,
        fetchFunction,
      });
      const response = await policy.request(
        new URL("https://prod.danawa.com/info/ajax/getProductPriceList.ajax.php?secret=private-query"),
        { method: "GET", headers: { Authorization: "private-header" } }
      );
      expect(response.status).toBe(403);
      expect(fetchFunction).toHaveBeenCalledTimes(1);
      const logged = String(warn.mock.calls[0]?.[0]);
      expect(JSON.parse(logged)).toMatchObject({
        httpStatus: 403,
        attempt: 1,
        contentType: "text/html",
        endpoint: "/info/ajax/getProductPriceList.ajax.php",
      });
      expect(logged).not.toContain("private-");
      expect(logged).not.toContain("private response");
    } finally {
      warn.mockRestore();
    }
  });

  it("reports a transport error code after exhausting retries", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fetchFunction = vi.fn(async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("private upstream detail"), { code: "ECONNRESET" }),
        });
      });
      const policy = new DanawaRequestPolicy({
        requestDelayMs: 0,
        retryCount: 1,
        retryBackoffMs: 1,
        timeoutMs: 1000,
        fetchFunction,
      });
      await expect(
        policy.request(new URL("https://prod.danawa.com/info/ajax/getProductPriceList.ajax.php"), {})
      ).rejects.toMatchObject({ stage: "HTTP" });
      expect(fetchFunction).toHaveBeenCalledTimes(2);
      const logged = String(warn.mock.calls[0]?.[0]);
      expect(JSON.parse(logged)).toMatchObject({ attempt: 2, causeCode: "ECONNRESET" });
      expect(logged).not.toContain("private upstream detail");
    } finally {
      warn.mockRestore();
    }
  });
});
