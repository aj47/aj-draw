import { describe, expect, it, vi } from "vitest";

import {
  BrandfetchClient,
  BRANDFETCH_API_KEY_SECRET,
  BRANDFETCH_CLIENT_ID_SECRET,
} from "../brandfetch.js";
import {
  MemorySecretStore,
  ProviderHttpError,
  ProviderTimeoutError,
  SafeStorageSecretStore,
  SecretStorageUnavailableError,
  type ProviderFetch,
} from "../common.js";
import { PexelsClient, PEXELS_API_KEY_SECRET } from "../pexels.js";
import { BrightDataClient, BRIGHTDATA_API_KEY_SECRET } from "../brightdata.js";

describe("BrightDataClient", () => {
  it("uses the Google Images SERP endpoint and exposes only inline raster results", async () => {
    const inlineImage = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEAQH/FBWvWQAAAABJRU5ErkJggg==";
    const fetch = vi.fn<ProviderFetch>(async () => new Response(JSON.stringify({
      images: [{
        link: "https://example.com/article",
        original_image: "https://untrusted.example/full.png",
        image_base64: inlineImage,
        title: "Example image",
        source: "Example",
      }],
      pagination: { next_page_link: "https://www.google.com/search?start=20" },
    })));
    const client = new BrightDataClient(
      new MemorySecretStore({ [BRIGHTDATA_API_KEY_SECRET]: "  bright-secret  " }),
      { fetch },
    );

    const result = await client.searchImages("canvas ideas");

    expect(String(fetch.mock.calls[0]?.[0])).toBe("https://api.brightdata.com/request");
    const init = fetch.mock.calls[0]?.[1];
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer bright-secret");
    const body = JSON.parse(String(init?.body)) as { zone: string; url: string; format: string };
    expect(body.zone).toBe("serp_api1");
    expect(body.format).toBe("raw");
    const googleUrl = new URL(body.url);
    expect(googleUrl.hostname).toBe("www.google.com");
    expect(googleUrl.searchParams.get("q")).toBe("canvas ideas");
    expect(googleUrl.searchParams.get("udm")).toBe("2");
    expect(googleUrl.searchParams.get("brd_json")).toBe("1");
    expect(googleUrl.searchParams.get("safe")).toBe("active");
    expect(googleUrl.searchParams.get("num")).toBe("20");
    expect(result.results[0]).toMatchObject({
      provider: "brightdata",
      previewUrl: inlineImage,
      downloadUrl: inlineImage,
      sourceUrl: "https://example.com/article",
      attribution: { provider: "Bright Data", required: true },
    });
    expect(JSON.stringify(result)).not.toContain("untrusted.example");
    expect(result.hasNextPage).toBe(true);
  });

  it("drops results without a safe source page and inline raster", async () => {
    const client = new BrightDataClient(
      new MemorySecretStore({ [BRIGHTDATA_API_KEY_SECRET]: "bright-secret" }),
      { fetch: async () => new Response(JSON.stringify({ images: [
        { link: "file:///private/data", image_base64: "data:image/png;base64,AAAA" },
        { link: "https://example.com", original_image: "https://example.com/image.png" },
      ] })) },
    );
    await expect(client.searchImages("unsafe")).resolves.toMatchObject({ results: [] });
  });

  it("surfaces Bright Data's effective backend status when the outer response is 200", async () => {
    const client = new BrightDataClient(
      new MemorySecretStore({ [BRIGHTDATA_API_KEY_SECRET]: "bright-secret" }),
      {
        fetch: async () => new Response("", {
          status: 200,
          headers: { "x-brd-status-code": "407" },
        }),
      },
    );

    await expect(client.searchImages("authentication failure")).rejects.toMatchObject({
      name: "ProviderHttpError",
      status: 407,
    });
  });
});

describe("BrandfetchClient", () => {
  it("uses only the allowlisted HTTPS endpoint and parses brand attribution", async () => {
    const fetch = vi.fn<ProviderFetch>(async () =>
      new Response(
        JSON.stringify([
          {
            brandId: "brand-1",
            name: "Acme",
            domain: "acme.example",
            icon: "https://evil.example/legacy-icon.png?c=client-secret",
            claimed: true,
          },
        ]),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-RateLimit-Limit": "100",
            "X-RateLimit-Remaining": "88",
          },
        },
      ),
    );
    const client = new BrandfetchClient(
      new MemorySecretStore({ [BRANDFETCH_CLIENT_ID_SECRET]: "client-secret" }),
      { fetch },
    );

    const result = await client.search("Acme / test");

    const requestUrl = new URL(String(fetch.mock.calls[0]?.[0]));
    expect(requestUrl.protocol).toBe("https:");
    expect(requestUrl.hostname).toBe("api.brandfetch.io");
    expect(requestUrl.pathname).toContain("Acme%20%2F%20test");
    expect(requestUrl.searchParams.get("c")).toBe("client-secret");
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
    expect(result.results[0]).toMatchObject({
      provider: "brandfetch",
      id: "brand-1",
      domain: "acme.example",
      claimed: true,
      attribution: { provider: "Brandfetch", required: false },
    });
    const rendererIconUrl = new URL(result.results[0]!.previewUrl!);
    expect(rendererIconUrl.hostname).toBe("cdn.brandfetch.io");
    expect(rendererIconUrl.pathname).toBe("/domain/acme.example");
    expect(rendererIconUrl.searchParams.get("c")).toBeNull();
    expect(JSON.stringify(result.results)).not.toContain("client-secret");
    expect(JSON.stringify(result.results)).not.toContain("evil.example");
    expect(result.rateLimit).toMatchObject({ limit: 100, remaining: 88 });
  });

  it("does not include query-string credentials in HTTP errors", async () => {
    const client = new BrandfetchClient(
      new MemorySecretStore({ [BRANDFETCH_CLIENT_ID_SECRET]: "never-leak-this" }),
      { fetch: async () => new Response("failure", { status: 500 }) },
    );
    const error = await client.search("Acme").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderHttpError);
    expect(String(error)).not.toContain("never-leak-this");
  });

  it("uses the server-side API key and selects an allowlisted raster logo", async () => {
    const fetch = vi.fn<ProviderFetch>(async () => new Response(JSON.stringify({
      logos: [
        {
          type: "logo",
          formats: [{
            src: "https://cdn.brandfetch.io/acme/logo.svg",
            format: "svg",
            width: 400,
            height: 100,
          }],
        },
        {
          type: "icon",
          formats: [
            {
              src: "https://evil.example/acme.png",
              format: "png",
              width: 512,
              height: 512,
            },
            {
              src: "https://asset.brandfetch.io/acme/icon.webp",
              format: "webp",
              width: 256,
              height: 256,
            },
          ],
        },
      ],
    })));
    const client = new BrandfetchClient(
      new MemorySecretStore({ [BRANDFETCH_API_KEY_SECRET]: "  server-secret\n" }),
      { fetch },
    );

    await expect(client.getBrandAsset("acme.example")).resolves.toEqual({
      downloadUrl: "https://asset.brandfetch.io/acme/icon.webp",
      mimeType: "image/webp",
      width: 256,
      height: 256,
    });
    const requestUrl = new URL(String(fetch.mock.calls[0]?.[0]));
    expect(requestUrl.pathname).toBe("/v2/brands/domain/acme.example");
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe("Bearer server-secret");
    expect(JSON.stringify(await client.getBrandAsset("acme.example"))).not.toContain("server-secret");
  });
});

describe("PexelsClient", () => {
  it("parses photo provenance and official rate-limit headers", async () => {
    const fetch = vi.fn<ProviderFetch>(async () =>
      new Response(
        JSON.stringify({
          page: 1,
          per_page: 20,
          total_results: 100,
          next_page: "https://api.pexels.com/v1/search?page=2",
          photos: [
            {
              id: 42,
              width: 2400,
              height: 1600,
              url: "https://www.pexels.com/photo/example-42/",
              photographer: "Ada Camera",
              photographer_url: "https://www.pexels.com/@ada-camera/",
              avg_color: "#aabbcc",
              src: {
                original: "https://images.pexels.com/photos/42/original.jpeg",
                large: "https://images.pexels.com/photos/42/large.jpeg",
              },
            },
          ],
        }),
        {
          status: 200,
          headers: {
            "X-Ratelimit-Limit": "20000",
            "X-Ratelimit-Remaining": "19684",
            "X-Ratelimit-Reset": "1893456000",
          },
        },
      ),
    );
    const client = new PexelsClient(
      new MemorySecretStore({ [PEXELS_API_KEY_SECRET]: "pexels-secret" }),
      { fetch },
    );

    const result = await client.searchPhotos("canvas", { orientation: "landscape" });

    const requestUrl = new URL(String(fetch.mock.calls[0]?.[0]));
    expect(requestUrl.origin).toBe("https://api.pexels.com");
    expect(requestUrl.pathname).toBe("/v1/search");
    expect(requestUrl.searchParams.get("orientation")).toBe("landscape");
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe("pexels-secret");
    expect(result.results[0]).toMatchObject({
      id: "42",
      downloadUrl: "https://images.pexels.com/photos/42/original.jpeg",
      attribution: {
        required: true,
        creatorName: "Ada Camera",
        text: "Photo by Ada Camera on Pexels",
      },
    });
    expect(result.rateLimit).toEqual({
      limit: 20000,
      remaining: 19684,
      resetAt: "2030-01-01T00:00:00.000Z",
      retryAfterSeconds: null,
    });
  });

  it("drops media URLs outside the Pexels image allowlist", async () => {
    const client = new PexelsClient(
      new MemorySecretStore({ [PEXELS_API_KEY_SECRET]: "pexels-secret" }),
      {
        fetch: async () =>
          new Response(
            JSON.stringify({
              page: 1,
              per_page: 1,
              total_results: 1,
              photos: [
                {
                  id: 1,
                  width: 100,
                  height: 100,
                  url: "https://www.pexels.com/photo/example-1/",
                  photographer: "Mallory",
                  src: {
                    original: "https://evil.example/image.jpg",
                    large: "https://evil.example/image.jpg",
                  },
                },
              ],
            }),
          ),
      },
    );
    await expect(client.searchPhotos("test")).resolves.toMatchObject({ results: [] });
  });

  it("aborts provider requests on timeout", async () => {
    const fetch: ProviderFetch = async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    const client = new PexelsClient(
      new MemorySecretStore({ [PEXELS_API_KEY_SECRET]: "pexels-secret" }),
      { fetch, timeoutMs: 10 },
    );
    await expect(client.searchPhotos("test")).rejects.toBeInstanceOf(ProviderTimeoutError);
  });
});

describe("SafeStorageSecretStore", () => {
  it("persists only safeStorage-encrypted bytes", async () => {
    const values = new Map<string, Uint8Array>();
    const persistence = {
      read: async (key: string) => values.get(key) ?? null,
      write: async (key: string, value: Uint8Array) => {
        values.set(key, value);
      },
      delete: async (key: string) => {
        values.delete(key);
      },
    };
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(`encrypted:${value}`),
      decryptString: (value: Uint8Array) => Buffer.from(value).toString("utf8").replace("encrypted:", ""),
    };
    const store = new SafeStorageSecretStore(safeStorage, persistence);

    await store.set("key", "plain-secret");

    expect(Buffer.from(values.get("key")!).toString("utf8")).toBe("encrypted:plain-secret");
    await expect(store.get("key")).resolves.toBe("plain-secret");
    await store.delete("key");
    await expect(store.get("key")).resolves.toBeNull();
  });

  it("never falls back to plaintext when encryption is unavailable", async () => {
    const store = new SafeStorageSecretStore(
      {
        isEncryptionAvailable: () => false,
        encryptString: () => new Uint8Array(),
        decryptString: () => "",
      },
      {
        read: async () => null,
        write: async () => undefined,
        delete: async () => undefined,
      },
    );
    await expect(store.set("key", "secret")).rejects.toBeInstanceOf(SecretStorageUnavailableError);
  });
});
