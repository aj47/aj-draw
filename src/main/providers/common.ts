export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Uint8Array;
  decryptString(value: Uint8Array): string;
}

export interface EncryptedSecretPersistence {
  read(key: string): Promise<Uint8Array | null>;
  write(key: string, value: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
}

export class SecretStorageUnavailableError extends Error {
  constructor() {
    super("Secure credential storage is unavailable");
    this.name = "SecretStorageUnavailableError";
  }
}

/**
 * Electron safeStorage encrypts values but does not persist them. This adapter
 * keeps encrypted persistence injectable so provider code never handles files
 * or Electron globals directly, and never falls back to plaintext storage.
 */
export class SafeStorageSecretStore implements SecretStore {
  constructor(
    private readonly safeStorage: SafeStorageAdapter,
    private readonly persistence: EncryptedSecretPersistence,
  ) {}

  async get(key: string): Promise<string | null> {
    this.assertAvailable();
    const encrypted = await this.persistence.read(key);
    return encrypted ? this.safeStorage.decryptString(encrypted) : null;
  }

  async set(key: string, value: string): Promise<void> {
    this.assertAvailable();
    if (!value.trim()) throw new Error("Secret value cannot be empty");
    await this.persistence.write(key, this.safeStorage.encryptString(value));
  }

  async delete(key: string): Promise<void> {
    await this.persistence.delete(key);
  }

  private assertAvailable(): void {
    if (!this.safeStorage.isEncryptionAvailable()) throw new SecretStorageUnavailableError();
  }
}

export class MemorySecretStore implements SecretStore {
  private readonly values = new Map<string, string>();

  constructor(initial: Readonly<Record<string, string>> = {}) {
    for (const [key, value] of Object.entries(initial)) this.values.set(key, value);
  }

  get(key: string): Promise<string | null> {
    return Promise.resolve(this.values.get(key) ?? null);
  }

  set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }

  delete(key: string): Promise<void> {
    this.values.delete(key);
    return Promise.resolve();
  }
}

export interface ProviderRateLimit {
  limit: number | null;
  remaining: number | null;
  resetAt: string | null;
  retryAfterSeconds: number | null;
}

export interface ProviderAttribution {
  provider: "Brandfetch" | "Pexels" | "Bright Data";
  required: boolean;
  text: string;
  providerUrl: string;
  creatorName?: string;
  creatorUrl?: string;
  sourceUrl?: string;
}

export interface ProviderSearchPage<TResult> {
  provider: "brandfetch" | "pexels" | "brightdata";
  results: TResult[];
  page: number;
  perPage: number;
  totalResults: number | null;
  hasNextPage: boolean;
  rateLimit: ProviderRateLimit;
}

export type ProviderFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly provider: "Brandfetch" | "Pexels" | "Bright Data",
    options: ErrorOptions = {},
  ) {
    super(message, options);
    this.name = "ProviderError";
  }
}

export class ProviderConfigurationError extends ProviderError {
  constructor(provider: "Brandfetch" | "Pexels" | "Bright Data") {
    super(`${provider} credentials are not configured`, provider);
    this.name = "ProviderConfigurationError";
  }
}

export class ProviderTimeoutError extends ProviderError {
  constructor(provider: "Brandfetch" | "Pexels" | "Bright Data", timeoutMs: number) {
    super(`${provider} request timed out after ${timeoutMs}ms`, provider);
    this.name = "ProviderTimeoutError";
  }
}

export class ProviderHttpError extends ProviderError {
  constructor(
    provider: "Brandfetch" | "Pexels" | "Bright Data",
    readonly status: number,
    readonly rateLimit: ProviderRateLimit,
  ) {
    super(`${provider} request failed with HTTP ${status}`, provider);
    this.name = "ProviderHttpError";
  }
}

export class ProviderResponseError extends ProviderError {
  constructor(
    provider: "Brandfetch" | "Pexels" | "Bright Data",
    message = "returned an invalid response",
    options: ErrorOptions = {},
  ) {
    super(`${provider} ${message}`, provider, options);
    this.name = "ProviderResponseError";
  }
}

function optionalPositiveNumber(raw: string | null): number | null {
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function resetDate(raw: string | null): string | null {
  const value = optionalPositiveNumber(raw);
  if (value === null) return null;
  const millis = value > 10_000_000_000 ? value : value * 1_000;
  const date = new Date(millis);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function parseRateLimit(headers: Headers): ProviderRateLimit {
  const first = (...names: string[]): string | null => {
    for (const name of names) {
      const value = headers.get(name);
      if (value !== null) return value;
    }
    return null;
  };
  return {
    limit: optionalPositiveNumber(first("x-ratelimit-limit", "x-rate-limit-limit", "ratelimit-limit")),
    remaining: optionalPositiveNumber(
      first("x-ratelimit-remaining", "x-rate-limit-remaining", "ratelimit-remaining"),
    ),
    resetAt: resetDate(first("x-ratelimit-reset", "x-rate-limit-reset", "ratelimit-reset")),
    retryAfterSeconds: optionalPositiveNumber(first("retry-after")),
  };
}

export function assertAllowedHttps(url: URL, allowedHosts: ReadonlySet<string>): void {
  if (url.protocol !== "https:" || url.username || url.password || !allowedHosts.has(url.hostname)) {
    throw new Error("Provider URL is not on the HTTPS allowlist");
  }
}

export function allowedRemoteUrl(
  value: unknown,
  allowedHosts?: ReadonlySet<string>,
): string | null {
  if (typeof value !== "string" || value.length > 8_192) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (allowedHosts && !allowedHosts.has(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export interface FetchJsonOptions {
  provider: "Brandfetch" | "Pexels" | "Bright Data";
  fetch: ProviderFetch;
  timeoutMs: number;
  allowedHosts: ReadonlySet<string>;
  headers?: HeadersInit;
  maxResponseBytes?: number;
}

export async function fetchJson(
  url: URL,
  options: FetchJsonOptions,
): Promise<{ data: unknown; headers: Headers }> {
  assertAllowedHttps(url, options.allowedHosts);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  timeout.unref?.();
  try {
    const response = await options.fetch(url, {
      method: "GET",
      headers: options.headers,
      redirect: "manual",
      signal: controller.signal,
    });
    const rateLimit = parseRateLimit(response.headers);
    if (!response.ok) throw new ProviderHttpError(options.provider, response.status, rateLimit);
    const text = await response.text();
    if (Buffer.byteLength(text) > (options.maxResponseBytes ?? 5 * 1024 * 1024)) {
      throw new ProviderResponseError(options.provider, "response was too large");
    }
    try {
      return { data: JSON.parse(text), headers: response.headers };
    } catch (error) {
      throw new ProviderResponseError(options.provider, "returned malformed JSON", { cause: error });
    }
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (controller.signal.aborted) throw new ProviderTimeoutError(options.provider, options.timeoutMs);
    throw new ProviderError(`${options.provider} request failed`, options.provider, { cause: error });
  } finally {
    clearTimeout(timeout);
  }
}
