import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DANAWA_GPU_CATEGORY } from "./danawaCategory";
import {
  reuseDanawaPreflightHistory,
  reuseDanawaPreflightPage,
  runDanawaPreflight,
} from "./danawaPreflight";

const list = `
  <input id="totalProductCount" value="1" />
  <li class="prod_item" id="productItem123">
    <a href="https://prod.danawa.com/info/?pcode=123" name="productName">GPU</a>
    <input id="productItem_categoryInfo_123" value="PC 주요 부품_그래픽카드" />
  </li>
`;
const history = { "24": { result: [{ date: "26-10", minPrice: 120_000 }] } };
const options = {
  workflow: "Danawa test",
  requestDelayMs: 0,
  timeoutMs: 100,
};
const fetchMock = vi.fn<typeof fetch>();
const listResponse = (body = list) =>
  new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("GITHUB_STEP_SUMMARY", "");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  fetchMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Danawa connectivity preflight", () => {
  it("probes only the list with the collection page size", async () => {
    fetchMock.mockResolvedValueOnce(listResponse());
    const result = await runDanawaPreflight({
      ...options,
      target: "PRODUCT_LIST",
      listCount: 30,
    });
    expect(result?.productPage?.products[0].externalProductId).toBe("123");
    expect(result?.history).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: "POST",
      redirect: "manual",
    });
    expect(
      (fetchMock.mock.calls[0][1]?.body as URLSearchParams).get("listCount")
    ).toBe("30");
    expect(console.info).toHaveBeenCalledWith(
      expect.stringContaining('"contentType":"text/html"')
    );
  });

  it("probes only history and recognizes explicit absence", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        "24": { count: 0 },
        "12": { result: [] },
        "6": { count: 0 },
      })
    );
    const result = await runDanawaPreflight({
      ...options,
      target: "PRICE_HISTORY",
    });
    expect(result?.history).toMatchObject({
      productId: "89732453",
      collection: { availability: "NO_SOURCE_DATA", prices: [] },
    });
    expect(result?.productPage).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("probes both endpoints and reuses their parsed responses once for matching requests", async () => {
    fetchMock
      .mockResolvedValueOnce(listResponse())
      .mockResolvedValueOnce(Response.json(history));
    const result = await runDanawaPreflight({ ...options, target: "ALL" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toMatchObject({
      search: expect.stringContaining("productCode=123"),
    });
    expect(result?.history?.collection.prices[0]?.price).toBe(120_000);

    const listClient = { fetchPage: vi.fn() };
    const listReader = reuseDanawaPreflightPage(
      listClient,
      result?.productPage
    );
    await listReader.fetchPage(DANAWA_GPU_CATEGORY, 1, "other GPU");
    await listReader.fetchPage(DANAWA_GPU_CATEGORY, 2);
    await expect(listReader.fetchPage(DANAWA_GPU_CATEGORY, 1)).resolves.toBe(
      result?.productPage
    );
    await listReader.fetchPage(DANAWA_GPU_CATEGORY, 1);
    expect(listClient.fetchPage).toHaveBeenCalledTimes(3);

    const collector = { collect: vi.fn() };
    const historyReader = reuseDanawaPreflightHistory(
      collector,
      result?.history
    );
    await historyReader.collect("456");
    await expect(historyReader.collect("123")).resolves.toBe(
      result?.history?.collection
    );
    await historyReader.collect("123");
    expect(collector.collect.mock.calls).toEqual([["456"], ["123"]]);
  });

  it.each([301, 401, 403, 404, 429, 503])(
    "stops collection without retries on HTTP %i",
    async (status) => {
      fetchMock.mockResolvedValueOnce(new Response("restricted", { status }));
      await expect(
        runDanawaPreflight({ ...options, target: "ALL" })
      ).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(`"httpStatus":${status}`)
      );
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('"status":"COLLECTION_SKIPPED"')
      );
    }
  );

  it.each([401, 403, 429])(
    "stops manual diagnostics on HTTP %i",
    async (status) => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status }));
      await expect(
        runDanawaPreflight({ ...options, target: "ALL", diagnostic: true })
      ).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledOnce();
    }
  );

  it("checks the other endpoint in manual diagnostics after a non-restriction failure", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json(history));
    await expect(
      runDanawaPreflight({ ...options, target: "ALL", diagnostic: true })
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toMatchObject({
      search: expect.stringContaining("productCode=89732453"),
    });
  });

  it.each([
    ["TIMEOUT", new DOMException("timed out", "TimeoutError")],
    ["DNS", new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } })],
    [
      "TLS",
      new TypeError("fetch failed", { cause: { code: "CERT_HAS_EXPIRED" } }),
    ],
    ["NETWORK", new TypeError("fetch failed")],
  ])("classifies %s and does not retry", async (type, error) => {
    fetchMock.mockRejectedValueOnce(error);
    await expect(
      runDanawaPreflight({ ...options, target: "ALL" })
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(`"failureType":"${type}"`)
    );
  });

  it.each([
    "<html><title>Access denied</title></html>",
    list.replace("그래픽카드", "CPU"),
    list.replace("prod.danawa.com", "example.com"),
    '<input id="totalProductCount" value="0" />',
  ])("rejects unverified category responses with HTTP 200", async (body) => {
    fetchMock.mockResolvedValueOnce(listResponse(body));
    await expect(
      runDanawaPreflight({ ...options, target: "ALL" })
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('"responseValid":false')
    );
  });

  it.each(["<html>Blocked</html>", "{bad json", '{"error":"not available"}'])(
    "rejects invalid price history responses with HTTP 200",
    async (body) => {
      fetchMock.mockResolvedValueOnce(new Response(body));
      await expect(
        runDanawaPreflight({ ...options, target: "PRICE_HISTORY" })
      ).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('"failureType":"PARSE"')
      );
    }
  );
});
