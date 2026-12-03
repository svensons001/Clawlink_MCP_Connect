#!/usr/bin/env node
import { createInterface } from "node:readline";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

const MAX_LINE_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 128 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const TASK_LIMIT = 50;
const PROTOCOL_VERSION = "2025-03-26";

function configuration() {
  const rawUrl = process.env.CLAWCLIP_CORE_URL || "http://127.0.0.1:4317";
  let baseUrl;
  try { baseUrl = new URL(rawUrl); } catch { throw new Error("CLAWCLIP_CORE_URL must be a valid HTTP(S) URL."); }
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") throw new Error("CLAWCLIP_CORE_URL must use HTTP or HTTPS.");
  if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) throw new Error("CLAWCLIP_CORE_URL must not include credentials, query, or fragment.");
  if (baseUrl.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(baseUrl.hostname)) {
    throw new Error("Plain HTTP is allowed only for a loopback ClawClip Core.");
  }
  const agentId = process.env.CLAWCLIP_AGENT_ID || "main";
  if (typeof agentId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(agentId)) {
    throw new Error("CLAWCLIP_AGENT_ID must be configured with the token-mapped agent ID.");
  }
  baseUrl.pathname = baseUrl.pathname.replace(/\/$/, "");
  let token = process.env.CLAWCLIP_API_TOKEN;
  if (!token) {
    const credentialsPath = resolve(process.env.CLAWCLIP_AGENT_CREDENTIALS_FILE || resolve(homedir(), ".config/clawclip/agent-credentials.json"));
    try {
      const fileStat = statSync(credentialsPath);
      if (!fileStat.isFile()) throw new Error("not_file");
      if (process.platform !== "win32" && (fileStat.mode & 0o077) !== 0) throw new Error("permissions");
      if (fileStat.size > 256 * 1024) throw new Error("too_large");
      const entries = JSON.parse(readFileSync(credentialsPath, "utf8"));
      if (!Array.isArray(entries)) throw new Error("invalid_shape");
      const matches = entries.filter((entry) => isRecord(entry) && entry.agentId === agentId);
      if (matches.length !== 1 || typeof matches[0].token !== "string") throw new Error("agent_not_found");
      token = matches[0].token;
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error("ClawClip agent credential file contains invalid JSON.");
      if (error instanceof Error && error.message === "permissions") throw new Error("ClawClip agent credential file must not be accessible to group or other users.");
      if (error instanceof Error && error.message === "too_large") throw new Error("ClawClip agent credential file exceeds the allowed size.");
      if (error instanceof Error && error.message === "invalid_shape") throw new Error("ClawClip agent credential file must contain an array.");
      if (error instanceof Error && error.message === "agent_not_found") throw new Error("ClawClip agent credential file must contain exactly one entry for the configured agent.");
      throw new Error("ClawClip agent credential file is unavailable; configure CLAWCLIP_AGENT_CREDENTIALS_FILE or CLAWCLIP_API_TOKEN.");
    }
  }
  if (typeof token !== "string" || token.length < 32) throw new Error("ClawClip agent token must be at least 32 characters.");
  return { baseUrl, token, agentId };
}

function send(message) {
  const line = JSON.stringify(message);
  if (Buffer.byteLength(line, "utf8") > MAX_RESPONSE_BYTES) {
    process.stderr.write("MCP response exceeded the configured size limit.\n");
    return;
  }
  process.stdout.write(line + "\n");
}

function rpcError(id, code, message) {
  send({ jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readJsonBounded(response) {
  const announced = Number(response.headers.get("content-length"));
  if (Number.isFinite(announced) && announced > MAX_RESPONSE_BYTES) throw new Error("ClawClip response exceeds the allowed size.");
  const reader = response.body && response.body.getReader();
  if (!reader) throw new Error("ClawClip returned an empty response.");
  const parts = [];
  let size = 0;
  while (true) {
    const item = await reader.read();
    if (item.done) break;
    size += item.value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error("ClawClip response exceeds the allowed size.");
    }
    parts.push(item.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Error("ClawClip returned invalid JSON."); }
}

async function coreRequest(path, options) {
  const config = configuration();
  const response = await fetch(new URL(path, config.baseUrl), {
    method: options && options.method ? options.method : "GET",
    headers: {
      authorization: "Bearer " + config.token,
      ...(options && options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options && options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    redirect: "error",
  });
  const result = await readJsonBounded(response);
  if (!response.ok) throw new Error("ClawClip request failed with HTTP " + response.status + ".");
  return result;
}

function safeId(value, label) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) {
    throw new Error(label + " must be 1–128 safe identifier characters.");
  }
  return value;
}

function validateProposal(input) {
  if (!isRecord(input)) throw new Error("Proposal arguments must be an object.");
  const allowed = input.operation === "task.create"
    ? ["operation", "projectId", "idempotencyKey", "changes"]
    : ["operation", "projectId", "taskId", "expectedVersion", "idempotencyKey", "changes"];
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new Error("Proposal contains unsupported fields.");
  if (input.operation !== "task.create" && input.operation !== "task.update") {
    throw new Error("Only task.create and task.update proposals are supported.");
  }
  const projectId = safeId(input.projectId, "projectId");
  if (typeof input.idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(input.idempotencyKey)) {
    throw new Error("idempotencyKey must be 8–128 safe characters.");
  }
  if (!isRecord(input.changes)) throw new Error("changes must be an object.");
  const changes = {};
  if (input.operation === "task.create" && Object.keys(input.changes).some((key) => key !== "title")) {
    throw new Error("task.create supports only changes.title.");
  }
  if (input.operation === "task.update" && Object.keys(input.changes).some((key) => key !== "title" && key !== "status")) {
    throw new Error("task.update supports only changes.title and changes.status.");
  }
  if (input.changes.title !== undefined) {
    if (typeof input.changes.title !== "string" || input.changes.title.trim().length === 0 || input.changes.title.length > 500) {
      throw new Error("changes.title must be non-empty and at most 500 characters.");
    }
    changes.title = input.changes.title;
  }
  if (input.operation === "task.create" && changes.title === undefined) throw new Error("task.create requires changes.title.");
  if (input.operation === "task.update" && input.changes.status !== undefined) {
    if (!["open", "in_progress", "blocked", "done"].includes(input.changes.status)) {
      throw new Error("changes.status is not a supported ClawClip task status.");
    }
    changes.status = input.changes.status;
  }
  if (input.operation === "task.update" && Object.keys(changes).length === 0) {
    throw new Error("task.update requires a title or status change.");
  }
  const payload = {
    operation: input.operation,
    projectId,
    idempotencyKey: input.idempotencyKey,
    changes,
  };
  if (input.operation === "task.update") {
    payload.taskId = safeId(input.taskId, "taskId");
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new Error("expectedVersion must be a positive safe integer.");
    }
    payload.expectedVersion = input.expectedVersion;
  }
  return payload;
}

const tools = [
  {
    name: "clawclip_health",
    description: "Check whether the configured local ClawClip Core is healthy.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "clawclip_list_my_tasks",
    description: "List up to 50 tasks assigned to the agent identity fixed in this MCP server configuration.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "clawclip_propose_task",
    description: "Submit a project-scoped task create/update proposal. A separate human reviewer must approve it before any task changes.",
    inputSchema: {
      type: "object",
      oneOf: [
        {
          type: "object",
          properties: {
            operation: { const: "task.create", type: "string" },
            projectId: { type: "string", minLength: 1, maxLength: 128 },
            idempotencyKey: { type: "string", minLength: 8, maxLength: 128 },
            changes: { type: "object", properties: { title: { type: "string", minLength: 1, maxLength: 500 } }, required: ["title"], additionalProperties: false },
          },
          required: ["operation", "projectId", "idempotencyKey", "changes"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: {
            operation: { const: "task.update", type: "string" },
            projectId: { type: "string", minLength: 1, maxLength: 128 },
            taskId: { type: "string", minLength: 1, maxLength: 128 },
            expectedVersion: { type: "integer", minimum: 1 },
            idempotencyKey: { type: "string", minLength: 8, maxLength: 128 },
            changes: { type: "object", properties: { title: { type: "string", minLength: 1, maxLength: 500 }, status: { enum: ["open", "in_progress", "blocked", "done"], type: "string" } }, minProperties: 1, additionalProperties: false },
          },
          required: ["operation", "projectId", "taskId", "expectedVersion", "idempotencyKey", "changes"],
          additionalProperties: false,
        },
      ],
    },
  },
];

async function callTool(name, input) {
  if (name === "clawclip_health") {
    const config = configuration();
    const response = await fetch(new URL("/healthz", config.baseUrl), {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: "error",
    });
    const data = await readJsonBounded(response);
    if (!response.ok || !isRecord(data) || data.status !== "ok") throw new Error("ClawClip Core health check did not report status ok.");
    return { status: "ok" };
  }
  if (name === "clawclip_list_my_tasks") {
    const config = configuration();
    const query = new URLSearchParams({ assignee: config.agentId, limit: String(TASK_LIMIT) });
    const result = await coreRequest("/api/v1/agent/tasks?" + query);
    if (!isRecord(result) || !Array.isArray(result.items) || result.items.length > TASK_LIMIT) {
      throw new Error("ClawClip returned an invalid task list.");
    }
    const items = result.items.map((row) => {
      if (!isRecord(row) ||
          typeof row.id !== "string" || row.id.length > 128 ||
          typeof row.title !== "string" || row.title.length > 500 ||
          typeof row.status !== "string" || row.status.length > 64 ||
          (row.projectName !== undefined && (typeof row.projectName !== "string" || row.projectName.length > 200))) {
        throw new Error("ClawClip returned a task with invalid fields.");
      }
      return {
        id: row.id,
        title: row.title,
        status: row.status,
        ...(typeof row.projectName === "string" ? { projectName: row.projectName } : {}),
      };
    });
    return { items };
  }
  if (name === "clawclip_propose_task") {
    const result = await coreRequest("/api/v1/agent/task-proposals", { method: "POST", body: validateProposal(input) });
    if (!isRecord(result) || typeof result.proposalId !== "string" ||
        !["pending", "approved", "rejected"].includes(String(result.status))) {
      throw new Error("ClawClip returned an invalid proposal receipt.");
    }
    return {
      proposalId: result.proposalId,
      status: result.status,
      message: "Proposal submitted; a human reviewer must approve it before the task changes.",
    };
  }
  throw new Error("Unknown ClawClip MCP tool.");
}

async function handle(request) {
  if (!isRecord(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    rpcError(null, -32600, "Invalid JSON-RPC request.");
    return;
  }
  const hasId = Object.hasOwn(request, "id");
  const id = request.id;
  const reply = (result) => { if (hasId) send({ jsonrpc: "2.0", id, result }); };

  if (request.method === "initialize") {
    const requested = isRecord(request.params) && typeof request.params.protocolVersion === "string"
      ? request.params.protocolVersion
      : PROTOCOL_VERSION;
    reply({
      protocolVersion: requested,
      capabilities: { tools: {} },
      serverInfo: { name: "clawlink-mcp-connect", version: "0.1.0" },
    });
  } else if (request.method.startsWith("notifications/")) {
    return;
  } else if (request.method === "ping") {
    reply({});
  } else if (request.method === "tools/list") {
    reply({ tools });
  } else if (request.method === "tools/call") {
    const params = request.params;
    if (!isRecord(params) || typeof params.name !== "string") {
      rpcError(id, -32602, "Invalid tools/call parameters.");
      return;
    }
    try {
      const value = await callTool(params.name, params.arguments || {});
      reply({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });
    } catch (error) {
      reply({ content: [{ type: "text", text: error instanceof Error ? error.message : "ClawClip request failed." }], isError: true });
    }
  } else if (hasId) {
    rpcError(id, -32601, "Method not found.");
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
    rpcError(null, -32700, "Request exceeds the configured size limit.");
    return;
  }
  let request;
  try { request = JSON.parse(line); } catch { rpcError(null, -32700, "Parse error."); return; }
  void handle(request).catch(() => {
    if (request && Object.hasOwn(request, "id")) rpcError(request.id, -32603, "Internal error.");
  });
});
input.on("close", () => process.exit(0));
