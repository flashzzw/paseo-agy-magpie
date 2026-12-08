/**
 * Gemini request normalization and per-turn thinking level injection.
 */

export const DEFAULT = "default";
export const CONTINUE_TEXT = "Continue.";
export const COMPACT_LAST_TEXT = "Write the summary of the conversation above that the system prompt asks for.";
const COMPACT_LEAD = 2048;
const COMPACT_SYSTEM_MARKERS = [
  "You are a helpful AI assistant tasked with summarizing conversations.",
  "You are a context summarization agent.",
  "You are a context summarization assistant.",
  "You are a specialized system component responsible for distilling chat history into a structured XML <state_snapshot>",
  "You are the component that summarizes a conversation when its context window is about to overflow.",
  "You are a context compaction engine. Your summary will REPLACE the original messages in the conversation context window.",
  "You are a helpful assistant that compacts conversation context.",
  "You are compacting a long conversation so it can continue WITHOUT losing context.",
  "You are UPDATING an existing conversation summary with new activity so the conversation can continue WITHOUT losing context.",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFunctionResponsePart(part: unknown): boolean {
  return isPlainObject(part) && ("functionResponse" in part || "function_response" in part);
}

function mergeableRole(turn: unknown): "user" | "model" | null {
  if (!isPlainObject(turn)) return null;
  const keys = Object.keys(turn);
  if (keys.length !== 2 || !Object.hasOwn(turn, "role") || !Object.hasOwn(turn, "parts")) {
    return null;
  }
  const role = turn.role;
  const parts = turn.parts;
  if ((role === "user" || role === "model") && Array.isArray(parts) && parts.length > 0) {
    if (!parts.some(isFunctionResponsePart)) {
      return role;
    }
  }
  return null;
}

function systemInstructionText(request: Record<string, unknown>): string {
  const instruction = request.systemInstruction ?? request.system_instruction;
  if (typeof instruction === "string") return instruction;
  if (!isPlainObject(instruction)) return "";
  const parts = instruction.parts;
  if (!Array.isArray(parts)) return "";
  const lines: string[] = [];
  for (const part of parts) {
    if (isPlainObject(part) && typeof part.text === "string") {
      lines.push(part.text);
    }
  }
  return lines.join("\n");
}

function isCompactingSystem(request: Record<string, unknown>): boolean {
  const head = systemInstructionText(request).slice(0, COMPACT_LEAD);
  return COMPACT_SYSTEM_MARKERS.some((marker) => head.includes(marker));
}

/**
 * Repair Gemini `contents` shapes that upstream rejects with HTTP 400 model-turn errors:
 * 1. Move `functionResponse` parts emitted under `role='model'` to `role='user'`.
 * 2. Split `role='user'` turns mixing `functionResponse` with text/media.
 * 3. Merge adjacent compatible turns of the same role.
 * 4. Append a trailing `role='user'` turn when `contents` still ends with `role='model'`.
 *
 * Returns true only when `request.contents` was modified.
 */
export function sanitizeGeminiContents(request: Record<string, unknown>): boolean {
  const contents = request.contents;
  if (!Array.isArray(contents) || contents.length === 0) {
    return false;
  }

  let changed = false;
  const normalized: unknown[] = [];

  for (const turn of contents) {
    if (!isPlainObject(turn) || !Array.isArray(turn.parts)) {
      normalized.push(turn);
      continue;
    }
    const role = turn.role;
    const parts = turn.parts;

    if (role === "model" && parts.some(isFunctionResponsePart)) {
      changed = true;
      if (parts.every(isFunctionResponsePart)) {
        normalized.push({ ...turn, role: "user" });
        continue;
      }
      let groupIsResp: boolean | null = null;
      let groupParts: unknown[] = [];
      for (const part of parts) {
        const partIsResp = isFunctionResponsePart(part);
        if (groupIsResp !== null && partIsResp !== groupIsResp) {
          normalized.push({ role: groupIsResp ? "user" : "model", parts: groupParts });
          groupParts = [];
        }
        groupIsResp = partIsResp;
        groupParts.push(part);
      }
      if (groupParts.length > 0) {
        normalized.push({ role: groupIsResp ? "user" : "model", parts: groupParts });
      }
      continue;
    }

    if (role === "user") {
      const responses = parts.filter(isFunctionResponsePart);
      const rest = parts.filter((part) => !isFunctionResponsePart(part));
      if (responses.length > 0 && rest.length > 0) {
        changed = true;
        normalized.push({ role: "user", parts: responses });
        normalized.push({ role: "user", parts: rest });
        continue;
      }
    }

    normalized.push(turn);
  }

  const merged: unknown[] = [];
  let index = 0;
  while (index < normalized.length) {
    const first = normalized[index]!;
    const role = mergeableRole(first);
    if (role === null) {
      merged.push(first);
      index += 1;
      continue;
    }
    const firstParts = (first as { parts: unknown[] }).parts;
    const extraParts: unknown[] = [];
    let nextIndex = index + 1;
    while (nextIndex < normalized.length && mergeableRole(normalized[nextIndex]) === role) {
      extraParts.push(...(normalized[nextIndex] as { parts: unknown[] }).parts);
      nextIndex += 1;
    }
    if (extraParts.length > 0) {
      changed = true;
      merged.push({ role, parts: [...firstParts, ...extraParts] });
    } else {
      merged.push(first);
    }
    index = nextIndex;
  }

  const last = merged[merged.length - 1];
  if (isPlainObject(last) && last.role === "model") {
    changed = true;
    const ask = isCompactingSystem(request) ? COMPACT_LAST_TEXT : CONTINUE_TEXT;
    merged.push({ role: "user", parts: [{ text: ask }] });
  }

  if (changed) {
    request.contents = merged;
  }
  return changed;
}

function stripQueryAndFragment(path: string): string {
  const queryIndex = path.indexOf("?");
  const hashIndex = path.indexOf("#");
  let end = path.length;
  if (queryIndex !== -1 && queryIndex < end) end = queryIndex;
  if (hashIndex !== -1 && hashIndex < end) end = hashIndex;
  const base = path.slice(0, end);
  // Also tolerate full URLs such as https://gateway.example/base/v1beta/models/...
  const schemeIndex = base.indexOf("://");
  if (schemeIndex !== -1) {
    const pathStart = base.indexOf("/", schemeIndex + 3);
    return pathStart === -1 ? "" : base.slice(pathStart);
  }
  return base;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function generationModel(path: string): string {
  const decoded = safeDecodeURIComponent(stripQueryAndFragment(path));
  const marker = "/models/";
  const markerIndex = decoded.indexOf(marker);
  if (markerIndex === -1) return "";
  const afterModels = decoded.slice(markerIndex + marker.length);
  const colonIndex = afterModels.lastIndexOf(":");
  if (colonIndex <= 0) return "";
  const resource = afterModels.slice(0, colonIndex);
  const method = afterModels.slice(colonIndex + 1);
  return method === "generateContent" || method === "streamGenerateContent" ? resource : "";
}

export function rewriteGeminiRequest(
  path: string,
  body: Buffer,
  levelFor: (modelId: string) => string | null,
): Buffer {
  const resource = generationModel(path);
  if (!resource) {
    return body;
  }
  const parsed: unknown = JSON.parse(body.toString("utf8"));
  if (!isPlainObject(parsed)) {
    return body;
  }

  let changed = sanitizeGeminiContents(parsed);
  const decodedCleanPath = safeDecodeURIComponent(stripQueryAndFragment(path));
  if (decodedCleanPath.endsWith(":streamGenerateContent")) {
    const level = levelFor(resource);
    if (level === DEFAULT) {
      const generation = isPlainObject(parsed.generationConfig)
        ? parsed.generationConfig
        : isPlainObject(parsed.generation_config)
          ? parsed.generation_config
          : null;
      const thinking = generation
        ? isPlainObject(generation.thinkingConfig)
          ? generation.thinkingConfig
          : isPlainObject(generation.thinking_config)
            ? generation.thinking_config
            : null
        : null;
      if (thinking) {
        for (const budgetField of ["thinkingBudget", "thinking_budget"] as const) {
          if (Object.hasOwn(thinking, budgetField)) {
            delete thinking[budgetField];
            changed = true;
          }
        }
      }
    } else if (level !== null) {
      const generationKey =
        Object.hasOwn(parsed, "generationConfig") || !Object.hasOwn(parsed, "generation_config")
          ? "generationConfig"
          : "generation_config";
      let generation = parsed[generationKey];
      if (!isPlainObject(generation)) {
        generation = {};
        parsed[generationKey] = generation;
      }
      const generationObj = generation as Record<string, unknown>;
      const thinkingKey =
        Object.hasOwn(generationObj, "thinkingConfig") || !Object.hasOwn(generationObj, "thinking_config")
          ? "thinkingConfig"
          : "thinking_config";
      let thinking = generationObj[thinkingKey];
      if (!isPlainObject(thinking)) {
        thinking = {};
        generationObj[thinkingKey] = thinking;
      }
      const thinkingObj = thinking as Record<string, unknown>;
      for (const field of ["thinkingBudget", "thinking_budget", "thinking_level"] as const) {
        delete thinkingObj[field];
      }
      thinkingObj.thinkingLevel = level.toUpperCase();
      changed = true;
    }
  }

  if (!changed) {
    return body;
  }
  return Buffer.from(JSON.stringify(parsed), "utf8");
}
