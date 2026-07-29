import { createHash } from "node:crypto";
import {
  type ProviderAttribution,
  type ProviderFetch,
  type ProviderSearchPage,
  type SecretStore,
  ProviderConfigurationError,
  ProviderHttpError,
  ProviderResponseError,
  ProviderTimeoutError,
  allowedRemoteUrl,
  parseRateLimit,
} from "./common.js";

export const BRIGHTDATA_API_KEY_SECRET = "providers.brightdata.api-key";
const BRIGHTDATA_API_URL = new URL("https://api.brightdata.com/request");
const BRIGHTDATA_API_HOSTS = new Set(["api.brightdata.com"]);
const SOURCE_PAGE_HOST_LIMIT = 512;
// Bright Data's parsed Google Images response embeds thumbnails as base64 and
// can legitimately exceed 25 MB even for a small result set. The API host and
// request shape are fixed; individual images remain independently capped.
const MAX_RESPONSE_BYTES = 120 * 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;
const SAFE_DATA_URL = /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-z0-9+/=]+)$/iu;

export interface BrightDataImageResult {
  provider: "brightdata";
  kind: "image";
  id: string;
  title: string;
  previewUrl: string;
  downloadUrl: string;
  sourceUrl: string;
  sourceName: string;
  attribution: ProviderAttribution;
}

export interface BrightDataSearchOptions {
  page?: number;
  perPage?: number;
}

export interface BrightDataClientOptions {
  fetch?: ProviderFetch;
  timeoutMs?: number;
  zone?: string;
}

function safeSourcePage(value: unknown): string | null {
  const url = allowedRemoteUrl(value);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.hostname.length > SOURCE_PAGE_HOST_LIMIT) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function inlineRaster(value: unknown): string | null {
  if (typeof value !== "string" || value.length > Math.ceil(MAX_INLINE_IMAGE_BYTES * 1.4)) return null;
  const match = SAFE_DATA_URL.exec(value);
  if (!match?.[2]) return null;
  const approximateBytes = Math.floor((match[2].length * 3) / 4);
  return approximateBytes > 0 && approximateBytes <= MAX_INLINE_IMAGE_BYTES ? value : null;
}

function parseImage(value: unknown, index: number): BrightDataImageResult | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const sourceUrl = safeSourcePage(input.link);
  const image = inlineRaster(input.image_base64) ?? inlineRaster(input.image);
  if (!sourceUrl || !image) return null;
  const sourceName = typeof input.source === "string" && input.source.trim()
    ? input.source.trim().slice(0, 512)
    : new URL(sourceUrl).hostname;
  const title = typeof input.title === "string" && input.title.trim()
    ? input.title.trim().slice(0, 1024)
    : `Web image from ${sourceName}`;
  const id = createHash("sha256")
    .update(`${sourceUrl}\n${String(input.original_image ?? "")}\n${index}`)
    .digest("hex")
    .slice(0, 32);
  const attributionText = `Source: ${sourceName} · check usage rights before publishing`;
  return {
    provider: "brightdata",
    kind: "image",
    id,
    title,
    previewUrl: image,
    downloadUrl: image,
    sourceUrl,
    sourceName,
    attribution: {
      provider: "Bright Data",
      required: true,
      text: attributionText,
      providerUrl: "https://brightdata.com/products/serp-api/google-search/images",
      sourceUrl,
    },
  };
}

function integer(value: number | undefined, fallback: number, min: number, max: number): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < min || resolved > max) {
    throw new ProviderResponseError("Bright Data", `pagination must be between ${min} and ${max}`);
  }
  return resolved;
}

export class BrightDataClient {
  private readonly fetch: ProviderFetch;
  private readonly timeoutMs: number;
  private readonly zone: string;

  constructor(
    private readonly secrets: SecretStore,
    options: BrightDataClientOptions = {},
  ) {
    this.fetch = options.fetch ?? globalThis.fetch;
    // Full Google Images JSON includes inline thumbnail bytes and can take
    // longer than the lightweight URL-only parser, especially on a cold zone.
    this.timeoutMs = options.timeoutMs ?? 60_000;
    // This personal build uses the dedicated, compatibility-tested Google SERP
    // API zone created for Image Studio.
    this.zone = options.zone ?? "serp_api1";
  }

  async searchImages(
    queryInput: string,
    options: BrightDataSearchOptions = {},
  ): Promise<ProviderSearchPage<BrightDataImageResult>> {
    const query = queryInput.trim();
    if (!query || query.length > 200) throw new ProviderResponseError("Bright Data", "query is invalid");
    const apiKey = (await this.secrets.get(BRIGHTDATA_API_KEY_SECRET))?.trim();
    if (!apiKey) throw new ProviderConfigurationError("Bright Data");
    const page = integer(options.page, 1, 1, 100);
    const perPage = integer(options.perPage, 20, 1, 50);
    const googleUrl = new URL("https://www.google.com/search");
    googleUrl.searchParams.set("q", query);
    // Google retired the legacy `tbm=isch` route in March 2026. Bright Data's
    // current SERP contract uses UDM 2 for image results.
    googleUrl.searchParams.set("udm", "2");
    googleUrl.searchParams.set("safe", "active");
    googleUrl.searchParams.set("hl", "en");
    googleUrl.searchParams.set("gl", "us");
    googleUrl.searchParams.set("num", String(perPage));
    // Full parsed JSON includes Bright Data-proxied inline thumbnails. This
    // lets Image Studio avoid hotlinking arbitrary result hosts.
    googleUrl.searchParams.set("brd_json", "1");
    if (page > 1) googleUrl.searchParams.set("start", String((page - 1) * perPage));

    if (!BRIGHTDATA_API_HOSTS.has(BRIGHTDATA_API_URL.hostname)) {
      throw new ProviderResponseError("Bright Data", "API host is not allowlisted");
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    timeout.unref?.();
    try {
      const response = await this.fetch(BRIGHTDATA_API_URL, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ zone: this.zone, url: googleUrl.toString(), format: "raw" }),
        redirect: "manual",
        signal: controller.signal,
      });
      const rateLimit = parseRateLimit(response.headers);
      if (!response.ok) throw new ProviderHttpError("Bright Data", response.status, rateLimit);
      // Bright Data can proxy a target/backend failure through an HTTP 200 and
      // expose the effective status in its response headers. Treat that status
      // as authoritative so configuration failures do not look like empty data.
      const targetStatus = Number(response.headers.get("x-brd-status-code"));
      if (Number.isInteger(targetStatus) && targetStatus >= 400) {
        throw new ProviderHttpError("Bright Data", targetStatus, rateLimit);
      }
      const declaredLength = Number(response.headers.get("content-length") ?? 0);
      if (declaredLength > MAX_RESPONSE_BYTES) {
        throw new ProviderResponseError("Bright Data", "response exceeds the size limit");
      }
      const text = await response.text();
      if (!text || Buffer.byteLength(text) > MAX_RESPONSE_BYTES) {
        throw new ProviderResponseError("Bright Data", "response is empty or too large");
      }
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch (error) {
        throw new ProviderResponseError("Bright Data", "returned invalid JSON", { cause: error });
      }
      if (typeof data !== "object" || data === null || Array.isArray(data)) {
        throw new ProviderResponseError("Bright Data");
      }
      const body = data as Record<string, unknown>;
      if (!Array.isArray(body.images)) throw new ProviderResponseError("Bright Data");
      const results = body.images
        .slice(0, perPage)
        .map(parseImage)
        .filter((result): result is BrightDataImageResult => result !== null);
      const pagination = typeof body.pagination === "object" && body.pagination !== null
        ? body.pagination as Record<string, unknown>
        : null;
      return {
        provider: "brightdata",
        results,
        page,
        perPage,
        totalResults: null,
        hasNextPage: typeof pagination?.next_page_link === "string",
        rateLimit,
      };
    } catch (error) {
      if (error instanceof ProviderHttpError || error instanceof ProviderResponseError) throw error;
      if (controller.signal.aborted) throw new ProviderTimeoutError("Bright Data", this.timeoutMs);
      throw new ProviderResponseError("Bright Data", "request failed", { cause: error });
    } finally {
      clearTimeout(timeout);
    }
  }
}
