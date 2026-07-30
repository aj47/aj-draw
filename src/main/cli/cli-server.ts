import { randomBytes } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { chmod, mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CLI_PROTOCOL_VERSION,
  CliRequestSchema,
  MAX_CLI_MESSAGE_BYTES,
  type CliRequest,
  type CliResponse,
} from "./protocol.js";

export type CliRequestHandler = (request: CliRequest) => Promise<unknown>;

async function replacePrivateFile(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  await rm(temporaryPath, { force: true });
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
  const { rename } = await import("node:fs/promises");
  await rename(temporaryPath, path);
  await chmod(path, 0o600);
}

function errorResponse(id: string, error: unknown): CliResponse {
  const candidate = error as { message?: unknown; code?: unknown };
  return {
    protocolVersion: CLI_PROTOCOL_VERSION,
    id,
    ok: false,
    error: {
      message: typeof candidate?.message === "string" ? candidate.message : String(error),
      ...(typeof candidate?.code === "string" ? { code: candidate.code } : {}),
    },
  };
}

export class CliServer {
  readonly socketPath: string;
  readonly connectionFile: string;
  private readonly token = randomBytes(32).toString("hex");
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();

  constructor(
    appDataDirectory: string,
    private readonly handler: CliRequestHandler,
  ) {
    const directory = join(appDataDirectory, "cli");
    this.socketPath = join(directory, "agent-canvas.sock");
    this.connectionFile = join(directory, "connection.json");
  }

  async start(): Promise<void> {
    if (this.server) return;
    await mkdir(dirname(this.socketPath), { recursive: true, mode: 0o700 });
    await rm(this.socketPath, { force: true });
    const server = createServer((socket) => this.accept(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.socketPath);
    });
    await chmod(this.socketPath, 0o600);
    await replacePrivateFile(this.connectionFile, `${JSON.stringify({
      protocolVersion: CLI_PROTOCOL_VERSION,
      socketPath: this.socketPath,
      token: this.token,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }, null, 2)}\n`);
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server) {
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await Promise.all([
      rm(this.connectionFile, { force: true }),
      rm(this.socketPath, { force: true }),
    ]);
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.setEncoding("utf8");
    let buffer = "";
    let handled = false;
    const respond = (response: CliResponse) => {
      if (socket.destroyed) return;
      socket.end(`${JSON.stringify(response)}\n`);
    };
    socket.on("data", (chunk: string) => {
      if (handled) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_CLI_MESSAGE_BYTES) {
        handled = true;
        respond(errorResponse("oversized", new Error("CLI request exceeded the 4 MB limit")));
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      handled = true;
      const raw = buffer.slice(0, newline);
      void (async () => {
        let requestId = "invalid";
        try {
          const request = CliRequestSchema.parse(JSON.parse(raw));
          requestId = request.id;
          if (request.token !== this.token) throw new Error("CLI authentication failed");
          const result = await this.handler(request);
          respond({ protocolVersion: CLI_PROTOCOL_VERSION, id: request.id, ok: true, result });
        } catch (error) {
          respond(errorResponse(requestId, error));
        }
      })();
    });
    socket.on("error", () => undefined);
  }
}
