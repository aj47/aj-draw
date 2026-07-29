import {
  type ProviderAttribution,
  type ProviderFetch,
  type ProviderSearchPage,
  type SecretStore,
  ProviderConfigurationError,
  ProviderResponseError,
  allowedRemoteUrl,
  fetchJson,
  parseRateLimit,
} from "./common.js";

export const PEXELS_API_KEY_SECRET = "providers.pexels.api-key";
const PEXELS_API_HOSTS = new Set(["api.pexels.com"]);
const PEXELS_IMAGE_HOSTS = new Set(["images.pexels.com"]);
const PEXELS_PAGE_HOSTS = new Set(["www.pexels.com", "pexels.com"]);

export type PexelsOrientation = "landscape" | "portrait" | "square";
export type PexelsSize = "large" | "medium" | "small";

export interface PexelsPhotoResult {
  provider: "pexels";
  kind: "image";
  id: string;
  title: string;
  width: number;
  height: number;
  averageColor: string | null;
  previewUrl: string;
  downloadUrl: string;
  sourceUrl: string;
  creatorName: string;
  creatorUrl: string | null;
  attribution: ProviderAttribution;
}

export interface PexelsSearchOptions {
  page?: number;
  perPage?: number;
  orientation?: PexelsOrientation;
  size?: PexelsSize;
  color?: string;
  locale?: string;
}

export interface PexelsClientOptions {
  fetch?: ProviderFetch;
  timeoutMs?: number;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parsePhoto(value: unknown): PexelsPhotoResult | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const id = positiveInteger(input.id);
  const width = positiveInteger(input.width);
  const height = positiveInteger(input.height);
  const sourceUrl = allowedRemoteUrl(input.url, PEXELS_PAGE_HOSTS);
  const creatorName = typeof input.photographer === "string"
    ? input.photographer.trim().slice(0, 512)
    : "Pexels creator";
  const creatorUrl = allowedRemoteUrl(input.photographer_url, PEXELS_PAGE_HOSTS);
  const sources =
    typeof input.src === "object" && input.src !== null && !Array.isArray(input.src)
      ? (input.src as Record<string, unknown>)
      : null;
  const original = sources ? allowedRemoteUrl(sources.original, PEXELS_IMAGE_HOSTS) : null;
  const preview = sources
    ? allowedRemoteUrl(sources.large, PEXELS_IMAGE_HOSTS) ??
      allowedRemoteUrl(sources.medium, PEXELS_IMAGE_HOSTS) ??
      original
    : null;
  if (id === null || width === null || height === null || !sourceUrl || !original || !preview) return null;
  const averageColor =
    typeof input.avg_color === "string" && /^#[0-9a-f]{6}$/iu.test(input.avg_color)
      ? input.avg_color
      : null;
  const attributionText = `Photo by ${creatorName || "a Pexels creator"} on Pexels`;
  return {
    provider: "pexels",
    kind: "image",
    id: String(id),
    title: `Photo by ${creatorName || "a Pexels creator"}`,
    width,
    height,
    averageColor,
    previewUrl: preview,
    downloadUrl: original,
    sourceUrl,
    creatorName: creatorName || "Pexels creator",
    creatorUrl,
    attribution: {
      provider: "Pexels",
      required: true,
      text: attributionText,
      providerUrl: "https://www.pexels.com/",
      creatorName: creatorName || "Pexels creator",
      creatorUrl: creatorUrl ?? undefined,
      sourceUrl,
    },
  };
}

function integer(value: number | undefined, fallback: number, min: number, max: number): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < min || resolved > max) {
    throw new ProviderResponseError("Pexels", `pagination must be between ${min} and ${max}`);
  }
  return resolved;
}

export class PexelsClient {
  private readonly fetch: ProviderFetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly secrets: SecretStore,
    options: PexelsClientOptions = {},
  ) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async searchPhotos(
    queryInput: string,
    options: PexelsSearchOptions = {},
  ): Promise<ProviderSearchPage<PexelsPhotoResult>> {
    const query = queryInput.trim();
    if (!query || query.length > 200) throw new ProviderResponseError("Pexels", "query is invalid");
    const apiKey = await this.secrets.get(PEXELS_API_KEY_SECRET);
    if (!apiKey) throw new ProviderConfigurationError("Pexels");
    const page = integer(options.page, 1, 1, 10_000);
    const perPage = integer(options.perPage, 20, 1, 80);
    const url = new URL("https://api.pexels.com/v1/search");
    url.searchParams.set("query", query);
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", String(perPage));
    if (options.orientation) url.searchParams.set("orientation", options.orientation);
    if (options.size) url.searchParams.set("size", options.size);
    if (options.color) url.searchParams.set("color", options.color.slice(0, 64));
    if (options.locale) url.searchParams.set("locale", options.locale.slice(0, 32));

    const response = await fetchJson(url, {
      provider: "Pexels",
      fetch: this.fetch,
      timeoutMs: this.timeoutMs,
      allowedHosts: PEXELS_API_HOSTS,
      headers: {
        Accept: "application/json",
        Authorization: apiKey,
      },
    });
    if (typeof response.data !== "object" || response.data === null || Array.isArray(response.data)) {
      throw new ProviderResponseError("Pexels");
    }
    const body = response.data as Record<string, unknown>;
    if (!Array.isArray(body.photos)) throw new ProviderResponseError("Pexels");
    const results = body.photos
      .map(parsePhoto)
      .filter((result): result is PexelsPhotoResult => result !== null);
    const totalResults = positiveInteger(body.total_results) ?? (body.total_results === 0 ? 0 : null);
    return {
      provider: "pexels",
      results,
      page: positiveInteger(body.page) ?? page,
      perPage: positiveInteger(body.per_page) ?? perPage,
      totalResults,
      hasNextPage: typeof body.next_page === "string" && body.next_page.length > 0,
      rateLimit: parseRateLimit(response.headers),
    };
  }
}
