import { connect } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliServer } from "../cli-server.js";

const temporaryDirectories: string[] = [];

async function request(socketPath: string, payload: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let output = "";
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on("data", (chunk) => { output += chunk; });
    socket.once("error", reject);
    socket.once("end", () => resolve(JSON.parse(output) as Record<string, unknown>));
  });
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
describe("CliServer", () => {
  it("publishes a private descriptor and accepts authenticated versioned requests", async () => {
    const root = await mkdtemp(join(tmpdir(), "eac-cli-"));
    temporaryDirectories.push(root);
    const server = new CliServer(root, async (input) => ({ method: input.method }));
    await server.start();
    try {
      const descriptor = JSON.parse(await readFile(server.connectionFile, "utf8")) as {
        token: string;
        socketPath: string;
      };
      const response = await request(descriptor.socketPath, {
        protocolVersion: 1,
        id: "request-1",
        token: descriptor.token,
        method: "status",
        params: {},
      });
      expect(response).toMatchObject({
        protocolVersion: 1,
        id: "request-1",
        ok: true,
        result: { method: "status" },
      });
    } finally {
      await server.stop();
    }
  });

  it("rejects callers that do not possess the per-run token", async () => {
    const root = await mkdtemp(join(tmpdir(), "eac-cli-"));
    temporaryDirectories.push(root);
    const server = new CliServer(root, async () => ({ secret: true }));
    await server.start();
    try {
      const response = await request(server.socketPath, {
        protocolVersion: 1,
        id: "request-2",
        token: "x".repeat(64),
        method: "status",
        params: {},
      });
      expect(response).toMatchObject({
        id: "request-2",
        ok: false,
        error: { message: "CLI authentication failed" },
      });
    } finally {
      await server.stop();
    }
  });
});
