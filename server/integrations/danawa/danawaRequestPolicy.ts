import { DanawaIntegrationError } from "./danawaErrors.js";
import { consoleLogger } from "../../logging/logger.js";
export type FetchFunction = typeof fetch;

export interface DanawaRequestPolicyOptions {
  requestDelayMs: number;
  retryCount: number;
  retryBackoffMs: number;
  timeoutMs: number;
  fetchFunction?: FetchFunction;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function retryAfterMilliseconds(response: Response): number | undefined {
  const value = response.headers.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

export class DanawaRequestPolicy {
  private readonly fetchFunction: FetchFunction;
  private nextRequestAt = 0;

  constructor(private readonly options: DanawaRequestPolicyOptions) {
    this.fetchFunction = options.fetchFunction ?? fetch;
  }

  async request(url: URL, init: RequestInit): Promise<Response> {
    // Do not log query parameters, request headers, response bodies or arbitrary URLs.
    const endpoint =
      url.origin === "https://prod.danawa.com" &&
      [
        "/list/ajax/getProductList.ajax.php",
        "/info/ajax/getProductPriceList.ajax.php",
      ].includes(url.pathname)
        ? url.pathname
        : "CONFIGURED_ENDPOINT";
    const startedAt = Date.now();
    const diagnostics = (attempt: number) => ({
      endpoint,
      method: init.method === "POST" ? "POST" : "GET",
      attempt: attempt + 1,
      elapsedMs: Date.now() - startedAt,
    });
    for (let attempt = 0; attempt <= this.options.retryCount; attempt += 1) {
      init.signal?.throwIfAborted();
      const now = Date.now();
      const requestAt = Math.max(now, this.nextRequestAt);
      this.nextRequestAt = requestAt + this.options.requestDelayMs;
      if (requestAt > now) await sleep(requestAt - now);

      try {
        const response = await this.fetchFunction(url, {
          ...init,
          signal: init.signal
            ? AbortSignal.any([
                init.signal,
                AbortSignal.timeout(this.options.timeoutMs),
              ])
            : AbortSignal.timeout(this.options.timeoutMs),
        });
        const retryable = response.status === 429 || response.status >= 500;
        if (!retryable || attempt === this.options.retryCount) {
          if (!response.ok) {
            const contentType = response.headers.get("content-type")?.split(";")[0]?.trim();
            consoleLogger.warn("Danawa HTTP response unsuccessful", {
              ...diagnostics(attempt),
              httpStatus: response.status,
              retryable,
              retryAfterMs: retryAfterMilliseconds(response),
              contentType:
                contentType && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(contentType)
                  ? contentType
                  : undefined,
            });
          }
          return response;
        }
        await response.body?.cancel();
        await sleep(
          retryAfterMilliseconds(response) ??
            this.options.retryBackoffMs * (attempt + 1)
        );
      } catch (error) {
        init.signal?.throwIfAborted();
        if (attempt === this.options.retryCount) {
          const cause = error instanceof Error ? error.cause : undefined;
          const code =
            typeof cause === "object" && cause !== null && "code" in cause
              ? cause.code
              : undefined;
          consoleLogger.warn("Danawa HTTP transport failure", {
            ...diagnostics(attempt),
            exceptionType: error instanceof Error ? error.name : typeof error,
            causeType: cause instanceof Error ? cause.name : undefined,
            causeCode:
              typeof code === "string" && /^[A-Z0-9_]+$/.test(code)
                ? code
                : undefined,
          });
          throw new DanawaIntegrationError(
            "Danawa request failed after retries",
            "HTTP",
            undefined,
            { cause: error }
          );
        }
        await sleep(this.options.retryBackoffMs * (attempt + 1));
      }
    }
    throw new DanawaIntegrationError("Danawa retry loop exhausted", "HTTP");
  }
}
