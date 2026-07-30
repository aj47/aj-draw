#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { connect } from "node:net";

const PROTOCOL_VERSION = 1;

const usage = `AJ Draw CLI

Usage:
  aj-draw status
  aj-draw projects list
  aj-draw projects create <name>
  aj-draw projects open <project-id>
  aj-draw assets import [--project <id>] <paths...>
  aj-draw context [--project <id>] [--scope selection|full-canvas]
  aj-draw prompt [--project <id>] [--scope selection|full-canvas] [--no-wait] <instruction>
  aj-draw proposal show [--project <id>]
  aj-draw proposal stage --file <proposal.json|-> --base-version <id> [--project <id>] [--scope selection|full-canvas]
  aj-draw proposal accept [proposal-id] [--project <id>]
  aj-draw proposal reject [proposal-id] [--project <id>]
  aj-draw agent cancel [--project <id>]
  aj-draw compositions list [--project <id>]
  aj-draw presentation on|off

The app must be running. Output is JSON; errors use a nonzero exit code.
`;

function parseArguments(values) {
  const options = {};
  const positionals = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === "--no-wait") {
      options.wait = false;
      continue;
    }
    if (value === "--compact") {
      options.compact = true;
      continue;
    }
    if (value?.startsWith("--")) {
      const name = value.slice(2).replace(/-([a-z])/gu, (_match, letter) => letter.toUpperCase());
      const next = values[index + 1];
      if (!next || next.startsWith("--")) throw new Error(`Missing value for ${value}`);
      options[name] = next;
      index += 1;
      continue;
    }
    if (value !== undefined) positionals.push(value);
  }
  return { options, positionals };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function loadProposal(path) {
  if (!path) throw new Error("proposal stage requires --file <proposal.json|->");
  const raw = path === "-" ? await readStdin() : await readFile(path, "utf8");
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("The proposal file must contain a JSON object");
  }
  return value;
}

async function connectionDescriptor(pathOverride) {
  const path = pathOverride
    ?? process.env.EAC_CLI_CONNECTION
    ?? join(homedir(), "Library", "Application Support", "excalidraw-agent-canvas", "cli", "connection.json");
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`AJ Draw is not reachable. Start the app, then retry. (${error instanceof Error ? error.message : String(error)})`);
  }
}

async function invoke(method, params, connectionPath) {
  const descriptor = await connectionDescriptor(connectionPath);
  if (descriptor.protocolVersion !== PROTOCOL_VERSION || !descriptor.socketPath || !descriptor.token) {
    throw new Error("AJ Draw CLI connection information is incompatible; update the CLI and app together");
  }
  const id = randomUUID();
  const request = JSON.stringify({
    protocolVersion: PROTOCOL_VERSION,
    id,
    token: descriptor.token,
    method,
    params,
  });
  return new Promise((resolve, reject) => {
    const socket = connect(descriptor.socketPath);
    let response = "";
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${request}\n`));
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.once("error", (error) => reject(new Error(`Could not connect to AJ Draw: ${error.message}`)));
    socket.once("end", () => {
      try {
        const parsed = JSON.parse(response.trim());
        if (parsed.id !== id) throw new Error("AJ Draw returned a mismatched response");
        if (!parsed.ok) throw new Error(parsed.error?.message ?? "AJ Draw rejected the command");
        resolve(parsed.result);
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function main() {
  const { options, positionals } = parseArguments(process.argv.slice(2));
  const [command, subcommand, ...rest] = positionals;
  if (!command || command === "help" || command === "--help") {
    process.stdout.write(usage);
    return;
  }
  const project = options.project ? { projectId: options.project } : {};
  const scope = options.scope ?? "selection";
  let method;
  let params;

  if (command === "status") [method, params] = ["status", {}];
  else if (command === "projects" && subcommand === "list") [method, params] = ["projects.list", {}];
  else if (command === "projects" && subcommand === "create") {
    const name = rest.join(" ").trim();
    if (!name) throw new Error("projects create requires a project name");
    [method, params] = ["projects.create", { name }];
  }
  else if (command === "projects" && subcommand === "open") {
    if (!rest[0]) throw new Error("projects open requires a project ID");
    [method, params] = ["projects.open", { projectId: rest[0] }];
  } else if (command === "assets" && subcommand === "import") {
    if (rest.length === 0) throw new Error("assets import requires one or more local file paths");
    [method, params] = ["assets.import", {
      ...project,
      paths: rest.map((path) => resolvePath(path)),
    }];
  } else if (command === "context") {
    [method, params] = ["canvas.context", { ...project, scope }];
  } else if (command === "prompt") {
    const prompt = [subcommand, ...rest].filter(Boolean).join(" ").trim();
    if (!prompt) throw new Error("prompt requires an instruction");
    [method, params] = ["agent.prompt", { ...project, scope, prompt, wait: options.wait !== false }];
  } else if (command === "proposal" && subcommand === "show") {
    [method, params] = ["proposal.get", project];
  } else if (command === "proposal" && subcommand === "stage") {
    const proposal = await loadProposal(options.file);
    if (!options.baseVersion) throw new Error("proposal stage requires --base-version from the context response");
    [method, params] = ["proposal.stage", {
      ...project,
      scope,
      baseVersionId: options.baseVersion,
      summary: proposal.summary,
      operations: proposal.operations,
    }];
  } else if (command === "proposal" && (subcommand === "accept" || subcommand === "reject")) {
    [method, params] = ["proposal.resolve", {
      ...project,
      ...(rest[0] ? { proposalId: rest[0] } : {}),
      accept: subcommand === "accept",
    }];
  } else if (command === "agent" && subcommand === "cancel") {
    [method, params] = ["agent.cancel", project];
  } else if (command === "compositions" && subcommand === "list") {
    [method, params] = ["compositions.list", { ...project, scope }];
  } else if (command === "presentation" && (subcommand === "on" || subcommand === "off")) {
    [method, params] = ["presentation.set", { enabled: subcommand === "on" }];
  } else {
    throw new Error(`Unknown command: ${positionals.join(" ")}\n\n${usage}`);
  }

  const result = await invoke(method, params, options.connection);
  process.stdout.write(`${JSON.stringify(result, null, options.compact ? 0 : 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`aj-draw: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
