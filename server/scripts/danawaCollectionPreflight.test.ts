import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  pool: vi.fn(() => ({ query: vi.fn(async () => ({ rows: [] })) })),
  close: vi.fn(async () => {}),
  live: vi.fn(async () => ({ executionStatus: "SUCCESS" })),
  history: vi.fn(async () => ({ failed: 0 })),
  discover: vi.fn(async () => ({ failedPages: 0, failedProducts: 0 })),
}));

vi.mock("../config/database", () => ({
  getDatabasePool: mocks.pool,
  closeDatabasePool: mocks.close,
}));
vi.mock("../services/livePriceSnapshot", () => ({
  refreshTrackedLivePriceSnapshot: mocks.live,
  livePriceExitCode: () => 0,
}));
vi.mock("../services/weeklyPriceRefresh", () => ({
  refreshWeeklyPrices: mocks.history,
}));
vi.mock("../services/danawaBulkBackfillService", () => ({
  DanawaBulkBackfillService: class {
    run = mocks.discover;
  },
  danawaBulkBackfillExitCode: () => 0,
}));

const list = `
  <input id="totalProductCount" value="1" />
  <li class="prod_item" id="productItem123">
    <a href="https://prod.danawa.com/info/?pcode=123" name="productName">GPU</a>
    <input id="productItem_categoryInfo_123" value="PC 주요 부품_그래픽카드" />
  </li>
`;
const commands = [
  {
    name: "live prices",
    load: () => import("./refreshLivePrices"),
    collection: mocks.live,
    endpoints: ["POST"],
  },
  {
    name: "weekly history",
    load: () => import("./refreshDanawa"),
    collection: mocks.history,
    endpoints: ["GET"],
  },
  {
    name: "discovery",
    load: () => import("./bulkBackfillDanawa"),
    collection: mocks.discover,
    endpoints: ["POST", "GET"],
  },
];

const fetchMock = vi.fn<typeof fetch>();
const previousExitCode = process.exitCode;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  process.exitCode = undefined;
  vi.stubEnv("DANAWA_REQUEST_DELAY_MS", "1");
  vi.stubEnv("GITHUB_STEP_SUMMARY", "");
  vi.stubGlobal("fetch", fetchMock);
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

afterEach(() => {
  process.exitCode = previousExitCode;
  fetchMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.each(commands)("$name command", ({ load, collection, endpoints }) => {
  it("stops before opening the database on preflight failure", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }));
    await load();
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(mocks.pool).not.toHaveBeenCalled();
    expect(collection).not.toHaveBeenCalled();
  });

  it("starts collection only after each required endpoint responds", async () => {
    fetchMock.mockImplementation(async (_url, init) => {
      expect(mocks.pool).not.toHaveBeenCalled();
      return init?.method === "POST"
        ? new Response(list)
        : Response.json({
            "24": { result: [{ date: "26-10", minPrice: 120_000 }] },
          });
    });
    await load();
    await vi.waitFor(() => expect(mocks.close).toHaveBeenCalledOnce(), {
      timeout: 2_000,
    });
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(
      endpoints
    );
    expect(mocks.pool).toHaveBeenCalledOnce();
    expect(collection).toHaveBeenCalledOnce();
    expect(process.exitCode ?? 0).toBe(0);
  });
});

it("leaves discovery data untouched when its second endpoint fails", async () => {
  fetchMock
    .mockResolvedValueOnce(new Response(list))
    .mockResolvedValueOnce(new Response(null, { status: 429 }));
  await import("./bulkBackfillDanawa");
  await vi.waitFor(() => expect(process.exitCode).toBe(1));
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(mocks.pool).not.toHaveBeenCalled();
  expect(mocks.discover).not.toHaveBeenCalled();
});
