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

export const BRANDFETCH_CLIENT_ID_SECRET = "providers.brandfetch.client-id";
export const BRANDFETCH_API_KEY_SECRET = "providers.brandfetch.api-key";
const BRANDFETCH_API_HOSTS = new Set(["api.brandfetch.io"]);
const BRANDFETCH_ASSET_HOSTS = new Set([
  "cdn.brandfetch.io",
  "asset.brandfetch.io",
  "cdn.brandfetch.com",
]);

export interface BrandfetchSearchResult {
  provider: "brandfetch";
  kind: "brand";
  id: string;
  title: string;
  name: string;
  domain: string;
  claimed: boolean;
  previewUrl: string | null;
  downloadUrl: string | null;
  sourceUrl: string;
  attribution: ProviderAttribution;
}

export interface BrandfetchClientOptions {
  fetch?: ProviderFetch;
  timeoutMs?: number;
}

export interface BrandfetchAssetResult {
  downloadUrl: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  width?: number;
  height?: number;
}

const BRAND_ASSET_FORMATS = {
  png: { mimeType: "image/png", rank: 0 },
  webp: { mimeType: "image/webp", rank: 1 },
  jpeg: { mimeType: "image/jpeg", rank: 2 },
  jpg: { mimeType: "image/jpeg", rank: 2 },
  gif: { mimeType: "image/gif", rank: 3 },
} as const;

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function parseBrandAsset(value: unknown): BrandfetchAssetResult | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (!Array.isArray(input.logos)) return null;
  const candidates: Array<BrandfetchAssetResult & { rank: number }> = [];
  for (const logoValue of input.logos) {
    if (typeof logoValue !== "object" || logoValue === null || Array.isArray(logoValue)) continue;
    const logo = logoValue as Record<string, unknown>;
    const typeRank = logo.type === "icon" ? 0 : logo.type === "symbol" ? 10 : logo.type === "logo" ? 20 : 30;
    if (!Array.isArray(logo.formats)) continue;
    for (const formatValue of logo.formats) {
      if (typeof formatValue !== "object" || formatValue === null || Array.isArray(formatValue)) continue;
      const format = formatValue as Record<string, unknown>;
      const formatName = typeof format.format === "string" ? format.format.toLowerCase() : "";
      const supported = BRAND_ASSET_FORMATS[formatName as keyof typeof BRAND_ASSET_FORMATS];
      if (!supported) continue;
      const downloadUrl = allowedRemoteUrl(format.src, BRANDFETCH_ASSET_HOSTS);
      if (!downloadUrl) continue;
      candidates.push({
        downloadUrl,
        mimeType: supported.mimeType,
        ...(positiveInteger(format.width) ? { width: positiveInteger(format.width) } : {}),
        ...(positiveInteger(format.height) ? { height: positiveInteger(format.height) } : {}),
        rank: typeRank + supported.rank,
      });
    }
  }
  candidates.sort((left, right) => left.rank - right.rank);
  const selected = candidates[0];
  if (!selected) return null;
  const { rank: _rank, ...asset } = selected;
  return asset;
}

function brandSourceUrl(domain: unknown): { domain: string; url: string } | null {
  if (typeof domain !== "string" || !domain.trim() || domain.length > 512) return null;
  const candidate = /^https?:\/\//iu.test(domain) ? domain : `https://${domain}`;
  try {
    const url = new URL(candidate);
    if (!url.hostname || url.username || url.password) return null;
    url.protocol = "https:";
    url.port = "";
    url.pathname = "/";
    url.search = "";
    url.hash = "";
    return { domain: url.hostname, url: url.toString() };
  } catch {
    return null;
  }
}

function parseBrand(value: unknown): BrandfetchSearchResult | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const source = brandSourceUrl(input.domain);
  if (!source || typeof input.brandId !== "string" || !input.brandId || input.brandId.length > 512) {
    return null;
  }
  const name = typeof input.name === "string" && input.name.trim()
    ? input.name.trim().slice(0, 512)
    : source.domain;
  // Search response icon links can use legacy CDN routes. Build the current,
  // documented Logo API route from the already-sanitized domain instead. The
  // renderer receives no credential; Electron main appends the client ID only
  // while making the allowlisted request.
  const icon = new URL(
    `https://cdn.brandfetch.io/domain/${encodeURIComponent(source.domain)}`,
  ).toString();
  return {
    provider: "brandfetch",
    kind: "brand",
    id: input.brandId,
    title: name,
    name,
    domain: source.domain,
    claimed: input.claimed === true,
    previewUrl: icon,
    downloadUrl: icon,
    sourceUrl: source.url,
    attribution: {
      provider: "Brandfetch",
      required: false,
      text: `${name} brand asset via Brandfetch`,
      providerUrl: "https://brandfetch.com/",
      sourceUrl: source.url,
    },
  };
}

export class BrandfetchClient {
  private readonly fetch: ProviderFetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly secrets: SecretStore,
    options: BrandfetchClientOptions = {},
  ) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async search(
    queryInput: string,
    options: { limit?: number } = {},
  ): Promise<ProviderSearchPage<BrandfetchSearchResult>> {
    const query = queryInput.trim();
    if (!query || query.length > 200) throw new ProviderResponseError("Brandfetch", "query is invalid");
    const clientId = await this.secrets.get(BRANDFETCH_CLIENT_ID_SECRET);
    if (!clientId) throw new ProviderConfigurationError("Brandfetch");
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 20)));
    const url = new URL(`https://api.brandfetch.io/v2/search/${encodeURIComponent(query)}`);
    url.searchParams.set("c", clientId);
    const response = await fetchJson(url, {
      provider: "Brandfetch",
      fetch: this.fetch,
      timeoutMs: this.timeoutMs,
      allowedHosts: BRANDFETCH_API_HOSTS,
      headers: { Accept: "application/json" },
    });
    if (!Array.isArray(response.data)) throw new ProviderResponseError("Brandfetch");
    const results = response.data
      .map(parseBrand)
      .filter((result): result is BrandfetchSearchResult => result !== null)
      .slice(0, limit);
    return {
      provider: "brandfetch",
      results,
      page: 1,
      perPage: limit,
      totalResults: response.data.length,
      hasNextPage: false,
      rateLimit: parseRateLimit(response.headers),
    };
  }

  async getBrandAsset(domainInput: string): Promise<BrandfetchAssetResult> {
    const source = brandSourceUrl(domainInput);
    if (!source) throw new ProviderResponseError("Brandfetch", "domain is invalid");
    const apiKey = (await this.secrets.get(BRANDFETCH_API_KEY_SECRET))?.trim();
    if (!apiKey) throw new ProviderConfigurationError("Brandfetch");
    const url = new URL(
      `https://api.brandfetch.io/v2/brands/domain/${encodeURIComponent(source.domain)}`,
    );
    const response = await fetchJson(url, {
      provider: "Brandfetch",
      fetch: this.fetch,
      timeoutMs: this.timeoutMs,
      allowedHosts: BRANDFETCH_API_HOSTS,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      maxResponseBytes: 10 * 1024 * 1024,
    });
    const asset = parseBrandAsset(response.data);
    if (!asset) throw new ProviderResponseError("Brandfetch", "returned no supported raster logo");
    return asset;
  }
}
