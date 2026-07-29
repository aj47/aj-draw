export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };
export type RequestId = string | number;

export interface CodexClientInfo {
  name: string;
  title: string;
  version: string;
}

export interface InitializeResult {
  userAgent?: string;
  platformFamily?: string;
  platformOs?: string;
  [key: string]: JsonValue | undefined;
}

export type CodexAccount =
  | { type: "apiKey" }
  | { type: "chatgpt"; email: string | null; planType: string }
  | { type: "amazonBedrock"; usesCodexManagedCredentials: boolean };

export interface AccountReadResult {
  account: CodexAccount | null;
  requiresOpenaiAuth: boolean;
}

export type ChatGptLoginRequest =
  | {
      type: "chatgpt";
      codexStreamlinedLogin?: boolean;
      useHostedLoginSuccessPage?: boolean;
      appBrand?: "codex" | "chatgpt";
    }
  | { type: "chatgptDeviceCode" };

export type ChatGptLoginResult =
  | { type: "chatgpt"; loginId: string; authUrl: string }
  | {
      type: "chatgptDeviceCode";
      loginId: string;
      verificationUrl: string;
      userCode: string;
    };

export interface CodexModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  isDefault: boolean;
  defaultReasoningEffort: string;
  inputModalities: string[];
  supportsPersonality: boolean;
  [key: string]: JsonValue;
}

export interface ModelListResult {
  data: CodexModel[];
  nextCursor: string | null;
}

export type DynamicToolOutputContentItem =
  | { type: "inputText"; text: string }
  | { type: "inputImage"; imageUrl: string }
  | { type: "inputAudio"; audioUrl: string };

export interface DynamicToolCallResult {
  contentItems: DynamicToolOutputContentItem[];
  success: boolean;
}

export interface DynamicToolCallParams {
  threadId: string;
  turnId: string;
  callId: string;
  namespace: string | null;
  tool: string;
  arguments: JsonValue;
}

export interface DynamicToolFunctionSpec {
  type: "function";
  name: string;
  description: string;
  inputSchema: JsonValue;
  deferLoading?: boolean;
}

export interface DynamicToolNamespaceSpec {
  type: "namespace";
  name: string;
  description: string;
  tools: DynamicToolFunctionSpec[];
}

export type DynamicToolSpec = DynamicToolFunctionSpec | DynamicToolNamespaceSpec;

export interface ThreadSummary {
  id: string;
  sessionId?: string;
  name?: string | null;
  [key: string]: JsonValue | undefined;
}

export interface ThreadStartResult {
  thread: ThreadSummary;
  model?: string;
  modelProvider?: string;
  [key: string]: JsonValue | ThreadSummary | undefined;
}

export interface CodexTurn {
  id: string;
  status: "completed" | "interrupted" | "failed" | "inProgress";
  items: JsonValue[];
  error: JsonValue | null;
  [key: string]: JsonValue;
}

export interface TurnStartResult {
  turn: CodexTurn;
}

export type UserInput =
  | { type: "text"; text: string; text_elements?: JsonValue[] }
  | { type: "image"; url: string; detail?: "low" | "high" | "auto" }
  | { type: "localImage"; path: string; detail?: "low" | "high" | "auto" }
  | { type: "skill"; name: string; path: string };

export interface ThreadStartParams {
  model?: string;
  cwd?: string;
  runtimeWorkspaceRoots?: string[];
  approvalPolicy?: "never" | "untrusted" | "on-request";
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  serviceName?: string;
  baseInstructions?: string;
  developerInstructions?: string;
  dynamicTools?: DynamicToolSpec[];
  ephemeral?: boolean;
}

export interface ThreadResumeParams {
  threadId: string;
  model?: string;
  cwd?: string;
  runtimeWorkspaceRoots?: string[];
  approvalPolicy?: "never" | "untrusted" | "on-request";
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  baseInstructions?: string;
  developerInstructions?: string;
}

export interface TurnStartParams {
  threadId: string;
  input: UserInput[];
  cwd?: string;
  runtimeWorkspaceRoots?: string[];
  approvalPolicy?: "never" | "untrusted" | "on-request";
  sandboxPolicy?: JsonObject;
  model?: string;
  effort?: string;
  outputSchema?: JsonValue;
}

export interface CodexNotification<TParams = JsonValue> {
  method: string;
  params: TParams;
}

export interface TurnCompletedParams {
  threadId: string;
  turn: CodexTurn;
}

export interface AgentMessageDeltaParams {
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
}

export interface SkillSummary {
  name: string;
  description?: string;
  enabled?: boolean;
  path?: string;
  [key: string]: JsonValue | undefined;
}

export interface SkillsListResult {
  data: Array<{ cwd: string; skills: SkillSummary[] }>;
}

export type DynamicToolHandler = (
  params: DynamicToolCallParams,
) => Promise<DynamicToolCallResult | JsonValue> | DynamicToolCallResult | JsonValue;

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isDynamicToolCallResult(value: unknown): value is DynamicToolCallResult {
  if (!isJsonObject(value) || typeof value.success !== "boolean" || !Array.isArray(value.contentItems)) {
    return false;
  }
  return value.contentItems.every((item) => {
    if (!isJsonObject(item) || typeof item.type !== "string") return false;
    if (item.type === "inputText") return typeof item.text === "string";
    if (item.type === "inputImage") return typeof item.imageUrl === "string";
    if (item.type === "inputAudio") return typeof item.audioUrl === "string";
    return false;
  });
}
