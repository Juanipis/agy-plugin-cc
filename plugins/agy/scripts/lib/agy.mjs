import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { binaryAvailable, runCommand } from "./process.mjs";

export const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";
export const TASK_THREAD_PREFIX = "Agy Companion Task";

export const VALID_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

const DEFAULT_PRINT_TIMEOUT = "10m0s";
const METADATA_COMMAND_TIMEOUT_MS = 15_000;
// agy -p takes the prompt via CLI arguments, so cap under Linux's ~128KB
// MAX_ARG_STRLEN to prevent E2BIG on huge diffs. Instructions come first, so
// truncating the tail drops only the end of the embedded diff.
const MAX_PROMPT_BYTES = 120_000;
const PROMPT_TRUNCATION_MARKER =
  "\n\n[... content truncated to fit the CLI argument size limit; read remaining files directly in the workspace ...]";

const GEMINI_HOME = path.join(os.homedir(), ".gemini");
const AGY_BRAIN_ROOT = path.join(GEMINI_HOME, "antigravity-cli", "brain");
const LAST_CONVERSATIONS_FILE = path.join(
  GEMINI_HOME,
  "antigravity-cli",
  "cache",
  "last_conversations.json"
);
const OAUTH_CREDS_FILE = path.join(GEMINI_HOME, "oauth_creds.json");
const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const FILE_MUTATION_TOOLS = new Set([
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content"
]);

export function isQuotaExhaustedError(text) {
  const value = String(text ?? "");
  return /(?:5[\s-]?hour|weekly)\s+(?:usage\s+)?limit|quota\s+(?:is\s+)?(?:exhausted|exceeded)|resource_exhausted|rate[\s-]?limit|\b429\b|usage limit reached/i.test(
    value
  );
}

export function resolveAgyTranscriptPath(conversationId, options = {}) {
  const id = String(conversationId ?? "").trim();
  if (!id || !SAFE_CONVERSATION_ID_RE.test(id)) {
    return null;
  }
  const brainRoot = options.brainRoot || process.env.AGY_BRAIN_DIR || AGY_BRAIN_ROOT;
  return path.join(brainRoot, id, ".system_generated", "logs", "transcript.jsonl");
}

function cleanAgyUserPrompt(content) {
  const raw = Array.isArray(content) ? content.map((part) => String(part ?? "")).join("\n") : String(content ?? "");
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .replace(/<\/?USER_REQUEST>/g, "")
    .trim();
}

function parseToolArgString(value) {
  if (typeof value !== "string") {
    return value == null ? "" : String(value);
  }
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function extractToolFilePath(args) {
  if (!args || typeof args !== "object") {
    return null;
  }
  for (const key of ["Path", "TargetFile", "path", "file_path", "filePath"]) {
    if (args[key]) {
      const value = parseToolArgString(args[key]).trim();
      if (value) {
        return value;
      }
    }
  }
  return null;
}

function summarizeToolCall(call) {
  const name = call?.name || "tool";
  const args = call?.args && typeof call.args === "object" ? call.args : {};
  const filePath = extractToolFilePath(args);
  if (filePath) {
    return `${name}(${filePath})`;
  }
  if (name === "run_command") {
    const summary = parseToolArgString(args.toolSummary || args.CommandLine || "");
    const compact = summary.replace(/\s+/g, " ").trim().slice(0, 140);
    return compact ? `run_command(${compact})` : "run_command";
  }
  if (name === "search_web" && args.query) {
    return `search_web(${parseToolArgString(args.query).slice(0, 100)})`;
  }
  return name;
}

/**
 * Read a local Agy conversation transcript from
 * `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`
 * and build a clean markdown handoff digest so Claude Code can seamlessly take over.
 */
export function readAgyConversationTranscript(conversationId, options = {}) {
  const transcriptPath = resolveAgyTranscriptPath(conversationId, options);
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return {
      found: false,
      conversationId: conversationId ?? null,
      transcriptPath,
      turnCount: 0,
      model: null,
      touchedFiles: [],
      artifacts: [],
      lastError: null,
      digest: "",
      truncated: false
    };
  }

  const maxChars = Math.max(2000, Number(options.maxChars) || 40_000);
  const raw = fs.readFileSync(transcriptPath, "utf8");
  const touchedFiles = new Set();
  const entries = [];
  let turnCount = 0;
  let lastModel = null;
  let lastThinking = "";
  let lastError = null;
  let hasFinalAssistantReply = false;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (typeof obj.model === "string" && obj.model.trim()) {
      lastModel = obj.model.trim();
    }

    if (obj.type === "USER_INPUT" || obj.source === "USER_EXPLICIT") {
      const text = cleanAgyUserPrompt(obj.content);
      if (text) {
        turnCount += 1;
        hasFinalAssistantReply = false;
        entries.push({ kind: "user", text: `### User (turn ${turnCount})\n${text}` });
      }
      continue;
    }

    if (obj.type === "PLANNER_RESPONSE") {
      if (typeof obj.thinking === "string" && obj.thinking.trim()) {
        lastThinking = obj.thinking.trim();
      }
      const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      if (toolCalls.length > 0) {
        const summaries = [];
        for (const call of toolCalls) {
          summaries.push(summarizeToolCall(call));
          if (FILE_MUTATION_TOOLS.has(call?.name)) {
            const fp = extractToolFilePath(call?.args);
            if (fp) {
              touchedFiles.add(fp);
            }
          }
        }
        entries.push({ kind: "tools", text: `**Agy actions:** ${summaries.join(", ")}` });
      }
      const content = typeof obj.content === "string" ? obj.content.trim() : "";
      if (content) {
        hasFinalAssistantReply = true;
        entries.push({ kind: "assistant", text: `### Agy\n${content}` });
      }
      continue;
    }

    if (obj.type === "ERROR_MESSAGE") {
      const errText =
        typeof obj.error === "string"
          ? obj.error.trim()
          : obj.error && typeof obj.error === "object"
            ? String(obj.error.message || JSON.stringify(obj.error)).trim()
            : typeof obj.content === "string"
              ? obj.content.trim()
              : "";
      if (errText) {
        lastError = errText;
        entries.push({ kind: "error", text: `### Agy Error\n${errText}` });
      }
    }
  }

  // If Agy stopped mid-turn before emitting a final reply, include its latest reasoning so Claude knows where it left off.
  if (!hasFinalAssistantReply && lastThinking) {
    entries.push({
      kind: "thinking",
      text: `### Agy Last In-Progress Reasoning\n${lastThinking.slice(0, 2000)}`
    });
  }

  // List any markdown artifacts stored in the conversation brain directory.
  const brainDir = path.dirname(path.dirname(path.dirname(transcriptPath)));
  let artifacts = [];
  try {
    artifacts = fs
      .readdirSync(brainDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => path.join(brainDir, entry.name))
      .sort();
  } catch {
    artifacts = [];
  }

  let digest = entries.map((entry) => entry.text).join("\n\n");
  let truncated = false;
  if (digest.length > maxChars) {
    truncated = true;
    const firstUser = entries.find((entry) => entry.kind === "user")?.text ?? "";
    const headBudget = Math.min(Math.floor(maxChars * 0.25), firstUser.length);
    const head = headBudget > 0 ? `${firstUser.slice(0, headBudget)}\n\n` : "";
    const marker = `[... middle of Agy transcript truncated (${digest.length} chars total); read full JSONL at ${transcriptPath} if needed ...]\n\n`;
    const tailBudget = Math.max(1000, maxChars - head.length - marker.length);
    digest = `${head}${marker}${digest.slice(digest.length - tailBudget)}`;
  }

  return {
    found: true,
    conversationId,
    transcriptPath,
    turnCount,
    model: lastModel,
    touchedFiles: [...touchedFiles],
    artifacts,
    lastError,
    digest: digest || "(Agy transcript file was empty.)",
    truncated
  };
}

export function capPromptBytes(prompt, maxBytes = MAX_PROMPT_BYTES) {
  const text = String(prompt ?? "");
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) {
    return { prompt: text, truncated: false };
  }
  const markerBytes = Buffer.byteLength(PROMPT_TRUNCATION_MARKER, "utf8");
  const budget = Math.max(0, maxBytes - markerBytes);
  const head = buffer.subarray(0, budget).toString("utf8");
  return { prompt: head + PROMPT_TRUNCATION_MARKER, truncated: true };
}

export function normalizeEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!VALID_EFFORT_LEVELS.has(normalized)) {
    throw new Error(
      `Invalid --effort value "${effort}". Expected one of: ${[...VALID_EFFORT_LEVELS].join(", ")}.`
    );
  }
  return normalized;
}

export function getAgyAvailability(cwd) {
  const versionCheck = binaryAvailable("agy", ["--version"], { cwd });
  if (versionCheck.available) {
    return versionCheck;
  }
  const helpCheck = binaryAvailable("agy", ["--help"], { cwd });
  if (helpCheck.available) {
    return { available: true, detail: "available (version unknown)" };
  }
  return versionCheck;
}

export function getSessionRuntimeStatus() {
  return { available: true, version: "CLI-only", label: "agy CLI (direct JSON)" };
}

function stripAnsiAndControl(text) {
  return String(text ?? "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");
}

function clampPercent(value) {
  if (!Number.isFinite(value)) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeBucket(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const fraction =
    typeof raw.remaining_fraction === "number"
      ? raw.remaining_fraction
      : typeof raw.remainingFraction === "number"
        ? raw.remainingFraction
        : null;
  const remainingPercent =
    fraction != null
      ? clampPercent(fraction * 100)
      : typeof raw.remainingPercent === "number"
        ? clampPercent(raw.remainingPercent)
        : null;
  const windowName =
    raw.window ||
    (/5\s*-?\s*hour|5h/i.test(String(raw.name ?? raw.id ?? "")) ? "5h" : /week/i.test(String(raw.name ?? raw.id ?? "")) ? "weekly" : "unknown");
  const resetTime =
    raw.reset_time && raw.reset_time !== "1970-01-01T00:00:00Z"
      ? raw.reset_time
      : raw.resetTime && raw.resetTime !== "1970-01-01T00:00:00Z"
        ? raw.resetTime
        : null;
  return {
    id: raw.id ?? null,
    name: raw.name ?? windowName,
    window: windowName,
    remainingFraction: fraction,
    remainingPercent,
    resetTime,
    description: raw.description ?? null
  };
}

function summarizeGroupBuckets(buckets) {
  const weekly = buckets.find((bucket) => bucket.window === "weekly") ?? null;
  const fiveHour = buckets.find((bucket) => bucket.window === "5h") ?? null;
  const percents = [weekly?.remainingPercent, fiveHour?.remainingPercent].filter((v) => typeof v === "number");
  return {
    weekly,
    fiveHour,
    lowestPercent: percents.length > 0 ? Math.min(...percents) : null
  };
}

/**
 * Parse output from `agy usage --json` (preferred) or plain-text `agy usage`.
 */
export function parseAgyUsageOutput(rawOutput) {
  const cleaned = stripAnsiAndControl(rawOutput).trim();
  if (!cleaned) {
    return null;
  }

  // 1. Try JSON envelope from `agy usage --json`.
  const jsonCandidate = extractJsonObjectText(cleaned);
  if (jsonCandidate) {
    try {
      const envelope = JSON.parse(jsonCandidate);
      const rawGroups = envelope?.command?.data?.groups;
      if (Array.isArray(rawGroups)) {
        const groups = rawGroups.map((group) => ({
          name: group.name ?? "Unknown",
          description: group.description ?? null,
          buckets: (Array.isArray(group.buckets) ? group.buckets : [])
            .map(normalizeBucket)
            .filter(Boolean)
        }));
        const geminiGroup = groups.find((group) => /gemini/i.test(group.name));
        const thirdPartyGroup = groups.find((group) => /claude|gpt|3p/i.test(group.name));
        return {
          source: "json",
          description: envelope?.command?.data?.description ?? null,
          groups,
          gemini: geminiGroup ? summarizeGroupBuckets(geminiGroup.buckets) : null,
          thirdParty: thirdPartyGroup ? summarizeGroupBuckets(thirdPartyGroup.buckets) : null
        };
      }
    } catch {
      // Fall through to text parser.
    }
  }

  // 2. Fallback: plain text table from `agy usage`.
  const byGroup = new Map();
  for (const line of cleaned.split(/\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^quota:?$/i.test(trimmed)) {
      continue;
    }
    const match = trimmed.match(/^(.+?)\s+(Weekly Limit Remaining|Five Hour Limit Remaining)\s+(\d+(?:\.\d+)?)%\s*(.*)$/i);
    if (!match) {
      continue;
    }
    const [, groupName, limitName, pctText, resetRaw] = match;
    const pct = clampPercent(Number(pctText));
    const windowName = /five hour/i.test(limitName) ? "5h" : "weekly";
    const resetTime = resetRaw.trim() && !resetRaw.trim().startsWith("1969-") && !resetRaw.trim().startsWith("1970-")
      ? resetRaw.trim()
      : null;
    if (!byGroup.has(groupName)) {
      byGroup.set(groupName, { name: groupName, description: null, buckets: [] });
    }
    byGroup.get(groupName).buckets.push({
      id: null,
      name: limitName,
      window: windowName,
      remainingFraction: pct != null ? pct / 100 : null,
      remainingPercent: pct,
      resetTime,
      description: null
    });
  }

  if (byGroup.size === 0) {
    return null;
  }

  const groups = [...byGroup.values()];
  const geminiGroup = groups.find((group) => /gemini/i.test(group.name));
  const thirdPartyGroup = groups.find((group) => /claude|gpt/i.test(group.name));
  return {
    source: "text",
    description: null,
    groups,
    gemini: geminiGroup ? summarizeGroupBuckets(geminiGroup.buckets) : null,
    thirdParty: thirdPartyGroup ? summarizeGroupBuckets(thirdPartyGroup.buckets) : null
  };
}

export function getAgyUsage(cwd) {
  const jsonRun = runCommand("agy", ["usage", "--json"], {
    cwd,
    timeout: METADATA_COMMAND_TIMEOUT_MS
  });
  if (!jsonRun.error && jsonRun.status === 0) {
    const parsed = parseAgyUsageOutput(jsonRun.stdout);
    if (parsed) {
      return { ok: true, usage: parsed, error: null, raw: jsonRun.stdout };
    }
  }

  // Fallback for older agy versions without `--json` on `agy usage`.
  const combinedErr = `${jsonRun.stderr}\n${jsonRun.stdout}`;
  if (/flag.*not defined|unknown flag/i.test(combinedErr)) {
    const textRun = runCommand("agy", ["usage"], {
      cwd,
      timeout: METADATA_COMMAND_TIMEOUT_MS
    });
    if (!textRun.error && textRun.status === 0) {
      const parsed = parseAgyUsageOutput(textRun.stdout);
      if (parsed) {
        return { ok: true, usage: parsed, error: null, raw: textRun.stdout };
      }
    }
    return {
      ok: false,
      usage: null,
      error: (textRun.stderr || textRun.stdout || textRun.error?.message || "Failed to fetch agy usage.").trim(),
      raw: textRun.stdout
    };
  }

  return {
    ok: false,
    usage: null,
    error: (jsonRun.stderr || jsonRun.stdout || jsonRun.error?.message || "Failed to fetch agy usage.").trim(),
    raw: jsonRun.stdout
  };
}

function classifyModelFamily(id, label) {
  const lowerId = String(id ?? "").toLowerCase();
  const lowerLabel = String(label ?? "").toLowerCase();
  if (lowerId.includes("orchestrator") || lowerLabel.startsWith("orchestrator")) {
    return "orchestrator";
  }
  if (lowerId.startsWith("gemini") || lowerLabel.includes("gemini")) {
    return "gemini";
  }
  if (lowerId.startsWith("claude") || lowerLabel.includes("claude")) {
    return "claude";
  }
  if (lowerId.startsWith("gpt") || lowerId.startsWith("o1") || lowerId.startsWith("o3") || lowerLabel.includes("gpt")) {
    return "gpt";
  }
  return "other";
}

function extractModelTier(id, label) {
  const lowerId = String(id ?? "").toLowerCase();
  const lowerLabel = String(label ?? "").toLowerCase();
  for (const tier of ["xhigh", "high", "medium", "low"]) {
    if (lowerId.endsWith(`-${tier}`) || lowerLabel.includes(`(${tier})`)) {
      return tier;
    }
  }
  return "default";
}

/**
 * Parse output from `agy models` (two-column "<id>   <Human Label>").
 */
export function parseAgyModelsOutput(rawOutput) {
  const cleaned = stripAnsiAndControl(rawOutput);
  const models = [];
  for (const line of cleaned.split(/\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^fetching /i.test(trimmed) || /^usage:/i.test(trimmed)) {
      continue;
    }
    // Non-TTY `agy models` outputs TSV (`<id>\t<label>`); TTY outputs padded spaces.
    const match = trimmed.match(/^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/i);
    if (!match) {
      continue;
    }
    const [, id, rawLabel] = match;
    const label = rawLabel.trim();
    models.push({
      id,
      label,
      family: classifyModelFamily(id, label),
      tier: extractModelTier(id, label)
    });
  }
  return models;
}

export function getAgyModels(cwd) {
  const run = runCommand("agy", ["models"], {
    cwd,
    timeout: METADATA_COMMAND_TIMEOUT_MS
  });
  if (run.error || run.status !== 0) {
    return {
      ok: false,
      models: [],
      error: (run.stderr || run.stdout || run.error?.message || "Failed to list agy models.").trim(),
      raw: run.stdout
    };
  }
  const models = parseAgyModelsOutput(run.stdout);
  return {
    ok: models.length > 0,
    models,
    error: models.length > 0 ? null : "No models parsed from `agy models` output.",
    raw: run.stdout
  };
}

function scoreGeminiModelSeries(model, deep) {
  const segments = new Set(model.id.toLowerCase().split(/[-_.]/));
  // Higher score = preferred. For adversarial/deep reviews we favor heavier
  // reasoning variants; for standard reviews/tasks/gates we favor balanced
  // fast-strong variants to preserve weekly quota.
  const order = deep
    ? ["hydrogen", "pro", "ultra", "argon", "neon", "carbon", "flash"]
    : ["neon", "carbon", "flash", "pro", "hydrogen", "argon", "ultra"];
  for (let index = 0; index < order.length; index += 1) {
    if (segments.has(order[index])) {
      return order.length - index;
    }
  }
  return 0;
}

function mapEffortToTargetTier(effort) {
  switch (effort) {
    case "max":
    case "xhigh":
      return "xhigh";
    case "high":
      return "high";
    case "medium":
      return "medium";
    case "low":
      return "low";
    default:
      return null;
  }
}

function buildExhaustedMessage(geminiQuota) {
  const details = [];
  if (geminiQuota?.fiveHour?.remainingPercent === 0) {
    const reset = geminiQuota.fiveHour.resetTime ? ` (resets ${geminiQuota.fiveHour.resetTime})` : "";
    details.push(`5-hour limit at 0%${reset}`);
  }
  if (geminiQuota?.weekly?.remainingPercent === 0) {
    const reset = geminiQuota.weekly.resetTime ? ` (resets ${geminiQuota.weekly.resetTime})` : "";
    details.push(`weekly limit at 0%${reset}`);
  }
  const summary = details.length > 0 ? details.join("; ") : "remaining quota at 0%";
  return `Gemini quota is exhausted (${summary}). Wait for quota refresh or pass an explicit --model <id> to override.`;
}

/**
 * Pick the best Gemini model for a given taskKind, requested effort, and current quota.
 * Always defaults to the Gemini family so Claude Code gets true cross-family review.
 */
export function selectRecommendedModel({
  models = [],
  usage = null,
  taskKind = "review",
  effort = null,
  preferFamily = "gemini"
} = {}) {
  const candidates = models.filter((model) => model.family === preferFamily);

  const geminiQuota = usage?.gemini ?? null;
  const weeklyPct = geminiQuota?.weekly?.remainingPercent ?? null;
  const fiveHourPct = geminiQuota?.fiveHour?.remainingPercent ?? null;
  const lowestPct = geminiQuota?.lowestPercent ?? null;

  const exhausted = lowestPct === 0;
  const exhaustedMessage = exhausted ? buildExhaustedMessage(geminiQuota) : null;

  const isDeepTask = taskKind === "adversarial-review" || taskKind === "deep-task";
  const isStopGate = taskKind === "stop-gate";
  const requestedTier = mapEffortToTargetTier(normalizeEffort(effort));

  let targetTier = "medium";
  if (requestedTier) {
    targetTier = requestedTier;
  } else if (lowestPct != null && lowestPct < 15) {
    targetTier = "low";
  } else if (isStopGate) {
    // Use medium when quota is comfortable so stop-gate reliably follows the
    // ALLOW/BLOCK contract; drop to low when quota tightens.
    const comfortableForGate = (weeklyPct == null || weeklyPct > 35) && (fiveHourPct == null || fiveHourPct > 25);
    targetTier = comfortableForGate ? "medium" : "low";
  } else if (isDeepTask) {
    const healthy = (weeklyPct == null || weeklyPct > 30) && (fiveHourPct == null || fiveHourPct > 25);
    targetTier = healthy ? "high" : "medium";
  } else {
    const comfortable = (weeklyPct == null || weeklyPct >= 20) && (fiveHourPct == null || fiveHourPct >= 20);
    targetTier = comfortable ? "medium" : "low";
  }

  let quotaWarning = null;
  if (exhausted) {
    quotaWarning = exhaustedMessage;
  } else if (lowestPct != null && lowestPct <= 10) {
    const parts = [];
    if (fiveHourPct != null) {
      parts.push(`5h: ${fiveHourPct}%`);
    }
    if (weeklyPct != null) {
      parts.push(`weekly: ${weeklyPct}%`);
    }
    quotaWarning = `Gemini quota is critically low (${parts.join(", ")}). Using lightweight tier; consider waiting for quota refresh.`;
  }

  if (candidates.length === 0) {
    return {
      model: null,
      label: null,
      tier: targetTier,
      reason: `no available ${preferFamily} models discovered; falling back to agy default`,
      quotaWarning,
      exhausted,
      exhaustedMessage,
      geminiQuota
    };
  }

  const tierFallbacks =
    targetTier === "xhigh"
      ? ["xhigh", "high", "medium", "low", "default"]
      : targetTier === "high"
        ? ["high", "xhigh", "medium", "low", "default"]
        : targetTier === "low"
          ? ["low", "medium", "high", "default"]
          : ["medium", "low", "high", "default"];

  let chosen = null;
  for (const tier of tierFallbacks) {
    const matching = candidates.filter((model) => model.tier === tier);
    if (matching.length > 0) {
      matching.sort((left, right) => scoreGeminiModelSeries(right, isDeepTask || targetTier === "xhigh" || targetTier === "high") - scoreGeminiModelSeries(left, isDeepTask || targetTier === "xhigh" || targetTier === "high"));
      chosen = matching[0];
      break;
    }
  }
  if (!chosen) {
    chosen = candidates[0];
  }

  const quotaParts = [];
  if (fiveHourPct != null) {
    quotaParts.push(`5h ${fiveHourPct}%`);
  }
  if (weeklyPct != null) {
    quotaParts.push(`weekly ${weeklyPct}%`);
  }
  const quotaNote = quotaParts.length > 0 ? `quota ${quotaParts.join(", ")}` : "quota unavailable";
  const effortNote = requestedTier ? `, effort ${effort}` : "";
  const reason = `auto (${taskKind}${effortNote}, ${quotaNote} -> ${chosen.tier})`;

  return {
    model: chosen.id,
    label: chosen.label,
    tier: chosen.tier,
    reason,
    quotaWarning,
    exhausted,
    exhaustedMessage,
    geminiQuota
  };
}

export function resolveExecutionModel(cwd, { requestedModel = null, taskKind = "review", effort = null } = {}) {
  const normalized = requestedModel == null ? "" : String(requestedModel).trim();
  if (normalized && normalized.toLowerCase() !== "auto") {
    return {
      model: normalized,
      label: normalized,
      autoSelected: false,
      reason: "explicit --model",
      quotaWarning: null,
      exhausted: false,
      exhaustedMessage: null,
      geminiQuota: null
    };
  }

  const modelsResult = getAgyModels(cwd);
  const usageResult = getAgyUsage(cwd);
  const geminiQuota = usageResult.ok ? usageResult.usage?.gemini ?? null : null;
  const exhausted = geminiQuota?.lowestPercent === 0;
  const exhaustedMessage = exhausted ? buildExhaustedMessage(geminiQuota) : null;

  if (!modelsResult.ok) {
    return {
      model: null,
      label: null,
      autoSelected: false,
      reason: "agy CLI default (model list unavailable)",
      quotaWarning:
        exhaustedMessage ??
        (geminiQuota?.lowestPercent != null && geminiQuota.lowestPercent <= 10
          ? `Gemini quota is critically low (${geminiQuota.lowestPercent}% remaining).`
          : null),
      exhausted,
      exhaustedMessage,
      geminiQuota
    };
  }

  const selection = selectRecommendedModel({
    models: modelsResult.models,
    usage: usageResult.usage,
    taskKind,
    effort
  });
  return {
    ...selection,
    autoSelected: Boolean(selection.model)
  };
}

/**
 * Fallback conversation id lookup for older agy builds without `--output-format json`.
 */
function resolveConversationKey(cwd) {
  try {
    return fs.realpathSync(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

export function readLatestConversationId(cwd) {
  let map;
  try {
    map = JSON.parse(fs.readFileSync(LAST_CONVERSATIONS_FILE, "utf8"));
  } catch {
    return null;
  }
  if (!map || typeof map !== "object") {
    return null;
  }
  const resolved = resolveConversationKey(cwd);
  if (map[resolved]) {
    return map[resolved];
  }
  const literal = path.resolve(cwd);
  return map[literal] ?? null;
}

export async function getAgyAuthStatus(cwd) {
  const avail = getAgyAvailability(cwd);
  if (!avail.available) {
    return {
      available: false,
      loggedIn: false,
      detail: "Agy CLI not found on PATH.",
      source: "local",
      authMethod: "google",
      verified: false,
      provider: "google"
    };
  }

  // Prefer live verification via `agy usage --json` (works with OS keyring too).
  const usageCheck = getAgyUsage(cwd);
  if (usageCheck.ok) {
    const gemini = usageCheck.usage?.gemini;
    const quotaSummary =
      gemini && (gemini.fiveHour?.remainingPercent != null || gemini.weekly?.remainingPercent != null)
        ? ` (Gemini quota: 5h ${gemini.fiveHour?.remainingPercent ?? "?"}%, weekly ${gemini.weekly?.remainingPercent ?? "?"}%)`
        : "";
    return {
      available: true,
      loggedIn: true,
      detail: `Authenticated with Google (verified via agy usage)${quotaSummary}.`,
      source: "agy-usage",
      authMethod: "google",
      verified: true,
      provider: "google",
      usage: usageCheck.usage
    };
  }

  let hasOauthFile = false;
  try {
    hasOauthFile = fs.readFileSync(OAUTH_CREDS_FILE, "utf8").trim().length > 0;
  } catch {
    hasOauthFile = false;
  }

  return {
    available: true,
    loggedIn: hasOauthFile,
    detail: hasOauthFile
      ? `Found ~/.gemini/oauth_creds.json, but live check failed (${usageCheck.error || "unknown error"}).`
      : "No Google credentials found. Run `agy` once interactively to sign in.",
    source: "local",
    authMethod: "google",
    verified: false,
    provider: "google",
    usage: null
  };
}

/**
 * Agy has no server/turn-interrupt API, so cancellation is handled by terminating
 * the local process tree in the companion.
 */
export async function interruptAppServerTurn() {
  return {
    attempted: false,
    interrupted: false,
    detail: "Agy CLI has no turn-interrupt API; cancellation stops the local process instead."
  };
}

export function findLatestTaskThread(cwd) {
  const id = readLatestConversationId(cwd);
  return id ? { id } : null;
}

export function buildPersistentTaskThreadName(prompt) {
  const normalized = String(prompt ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return TASK_THREAD_PREFIX;
  }
  return `${TASK_THREAD_PREFIX}: ${normalized.slice(0, 60)}`;
}

function extractJsonObjectText(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed;
  }
  // Sometimes warnings appear before the final JSON line; scan lines from the bottom.
  const lines = trimmed.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (line.startsWith("{") && line.endsWith("}")) {
      return line;
    }
  }
  return null;
}

/**
 * Parse the JSON envelope emitted by `agy -p --output-format json`.
 * Returns null if stdout is not an Agy JSON envelope (e.g. older CLI build).
 */
export function parseAgyJsonEnvelope(rawOutput) {
  const candidate = extractJsonObjectText(stripAnsiAndControl(rawOutput));
  if (!candidate) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const hasStructuredOutput =
    parsed.structured_output !== null &&
    typeof parsed.structured_output === "object" &&
    !Array.isArray(parsed.structured_output);
  const looksLikeEnvelope =
    typeof parsed.response === "string" ||
    typeof parsed.conversation_id === "string" ||
    hasStructuredOutput;
  if (!looksLikeEnvelope) {
    return null;
  }

  const envelopeError =
    typeof parsed.error === "string" && parsed.error.trim()
      ? parsed.error.trim()
      : parsed.error && typeof parsed.error === "object" && typeof parsed.error.message === "string" && parsed.error.message.trim()
        ? parsed.error.message.trim()
        : null;

  return {
    conversationId: typeof parsed.conversation_id === "string" && parsed.conversation_id.trim() ? parsed.conversation_id.trim() : null,
    status: typeof parsed.status === "string" ? parsed.status : null,
    response: typeof parsed.response === "string" ? parsed.response : "",
    structuredOutput: hasStructuredOutput ? parsed.structured_output : null,
    error: envelopeError,
    durationSeconds: typeof parsed.duration_seconds === "number" ? parsed.duration_seconds : null,
    numTurns: typeof parsed.num_turns === "number" ? parsed.num_turns : null,
    usage: parsed.usage && typeof parsed.usage === "object" ? parsed.usage : null
  };
}

export function parseStructuredOutput(rawOutput, fallback = {}) {
  const text = typeof rawOutput === "string" ? rawOutput : "";
  const fenced = text.match(/```json\s*\n([\s\S]*?)\n```/i)?.[1];
  const candidate = fenced ?? text;
  try {
    return { parsed: JSON.parse(candidate), rawOutput: text, parseError: null };
  } catch (err) {
    return { parsed: fallback, rawOutput: text, parseError: err.message };
  }
}

export function readOutputSchema(schemaPath) {
  try {
    return JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  } catch {
    return null;
  }
}

function describeReviewTarget(target) {
  if (target?.type === "baseBranch" && target.branch) {
    return `the changes on the current branch compared to base branch "${target.branch}"`;
  }
  return "the uncommitted changes in this repository";
}

function buildReviewPrompt(options = {}) {
  const scope = describeReviewTarget(options.target);
  const lines = [
    "You are an independent senior engineer performing a READ-ONLY code review. Do not modify, create, or delete any files.",
    `Review scope: ${scope}.`,
    "If CLAUDE.md or AGENTS.md exists in the workspace, respect its project rules when judging changes.",
    "Focus on real correctness bugs, edge cases, regressions, security issues, and architectural flaws — skip trivial style nits.",
    "Group findings by severity (Blocking / Important / Minor), citing exact `file:line` references and concrete fixes. If the change looks solid, say so concisely."
  ];
  if (options.content && options.content.trim()) {
    lines.push("", "Here is the diff / context to review:", "", options.content.trim());
  }
  return lines.join("\n");
}

/**
 * Build CLI arguments for `agy` in print mode.
 * Uses `--print=<prompt>` at the end so prompts starting with `-` (e.g. unified diffs)
 * can never be misinterpreted as flags.
 */
export function buildAgyPrintArgs(cwd, options = {}) {
  const legacy = Boolean(options.legacy);
  // agy does not treat process.cwd() as its workspace automatically; pin it via --add-dir.
  const args = ["--add-dir", cwd];

  if (options.resumeThreadId) {
    args.push("--conversation", options.resumeThreadId);
  } else if (options.resumeLast) {
    args.push("--continue");
  }

  if (options.model) {
    args.push("--model", options.model);
  }

  const effort = normalizeEffort(options.effort);
  const modelAlreadyEncodesEffort =
    effort && options.model && String(options.model).toLowerCase().endsWith(`-${effort}`);
  if (!legacy && effort && !modelAlreadyEncodesEffort) {
    args.push("--effort", effort);
  }

  // Always run with --sandbox so autonomous runs respect terminal restrictions.
  args.push("--sandbox");
  if (options.sandbox === "workspace-write") {
    args.push("--mode", "accept-edits");
  }
  args.push("--dangerously-skip-permissions");

  if (!legacy) {
    args.push("--disable-slash-commands");
    args.push("--output-format", "json");
    if (options.outputSchemaPath) {
      args.push("--json-schema", options.outputSchemaPath);
    }
  }

  args.push("--print-timeout", options.printTimeout || DEFAULT_PRINT_TIMEOUT);

  if (options.prompt) {
    if (legacy) {
      args.push("-p", options.prompt);
    } else {
      args.push(`--print=${options.prompt}`);
    }
  }

  return args;
}

export async function runAppServerReview(cwd, options = {}) {
  const { prompt, truncated } = capPromptBytes(buildReviewPrompt(options));
  if (truncated && options.onProgress) {
    options.onProgress({
      message: "Diff exceeded the CLI argument limit; truncated embedded diff (Agy can still read files in the workspace).",
      phase: "running"
    });
  }
  const argOptions = {
    prompt,
    model: options.model,
    effort: options.effort,
    sandbox: "read-only",
    printTimeout: options.printTimeout
  };
  return runAgyCommandWithLegacyFallback(cwd, argOptions, options.onProgress);
}

export async function runAppServerTurn(cwd, options = {}) {
  const { prompt, truncated } = capPromptBytes(options.prompt || options.defaultPrompt || "");
  if (truncated && options.onProgress) {
    options.onProgress({
      message: "Prompt exceeded the CLI argument limit; truncated the input.",
      phase: "running"
    });
  }
  const argOptions = {
    prompt,
    resumeThreadId: options.resumeThreadId,
    resumeLast: options.resumeLast,
    model: options.model,
    effort: options.effort,
    sandbox: options.sandbox,
    outputSchemaPath: options.outputSchemaPath,
    printTimeout: options.printTimeout
  };
  return runAgyCommandWithLegacyFallback(cwd, argOptions, options.onProgress);
}

function extractMessageText(content) {
  if (typeof content === "string") {
    return content.trim();
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text ?? ""))
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return "";
}

function buildTranscriptDigest(sourcePath, maxChars = 12000) {
  const raw = fs.readFileSync(sourcePath, "utf8");
  const parts = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const message = entry.message ?? entry;
    const role = message.role ?? entry.type;
    if (role !== "user" && role !== "assistant") {
      continue;
    }
    const text = extractMessageText(message.content ?? message.text);
    if (text) {
      parts.push(`## ${role}\n${text}`);
    }
  }
  let digest = parts.join("\n\n");
  if (digest.length > maxChars) {
    digest = `...(earlier context truncated)...\n\n${digest.slice(digest.length - maxChars)}`;
  }
  return digest || "(No readable messages were found in the Claude transcript.)";
}

/**
 * Real transfer: seed a fresh agy conversation with a digest of the Claude
 * transcript and capture the exact conversation id from `--output-format json`.
 */
export async function importExternalAgentSession(cwd, options = {}) {
  const digest = buildTranscriptDigest(options.sourcePath);
  const prompt = [
    "The text below is a digest of a Claude Code session. Load it as context so we can continue the work here in Agy.",
    "",
    digest,
    "",
    "Acknowledge that you have the context and summarize the current state in 2-3 sentences. Do not modify files yet."
  ].join("\n");

  const result = await runAgyCommandWithLegacyFallback(
    cwd,
    {
      prompt,
      model: options.model,
      effort: options.effort,
      sandbox: "read-only",
      printTimeout: options.printTimeout
    },
    options.onProgress
  );

  return {
    threadId: result.threadId,
    status: result.exitCode ?? (result.status === "completed" ? 0 : 1),
    summary: result.finalMessage,
    stderr: result.stderr,
    usage: result.usage ?? null,
    durationSeconds: result.durationSeconds ?? null
  };
}

function buildFailureResult(previousId, message) {
  return {
    status: "failed",
    exitCode: 1,
    threadId: previousId ?? null,
    sourceThreadId: previousId ?? null,
    turnId: null,
    finalMessage: "",
    reviewText: "",
    structuredOutput: null,
    durationSeconds: null,
    numTurns: null,
    usage: null,
    stderr: message,
    error: { message },
    reasoningSummary: [],
    touchedFiles: []
  };
}

function summarizeArgsForProgress(args) {
  return args
    .map((arg) => (arg.startsWith("--print=") ? `--print=<${arg.length - 8} chars>` : arg))
    .join(" ");
}

function isUnknownFlagFailure(result) {
  if (!result || result.status === "completed") {
    return false;
  }
  const combined = `${result.stderr ?? ""}\n${result.error?.message ?? ""}\n${result.finalMessage ?? ""}`;
  return /flag provided but not defined|unknown flag|flag needs an argument/i.test(combined);
}

async function runAgyCommandWithLegacyFallback(cwd, argOptions, onProgress) {
  const modernArgs = buildAgyPrintArgs(cwd, argOptions);
  const first = await runAgyCommand(cwd, modernArgs, onProgress);
  if (!isUnknownFlagFailure(first)) {
    return first;
  }
  if (onProgress) {
    onProgress({
      message: "Detected older agy CLI without modern print flags; retrying in legacy plain-text mode.",
      phase: "running"
    });
  }
  const legacyArgs = buildAgyPrintArgs(cwd, { ...argOptions, legacy: true });
  return runAgyCommand(cwd, legacyArgs, onProgress);
}

function runAgyCommand(cwd, fullArgs, onProgress) {
  return new Promise((resolve) => {
    const previousId = readLatestConversationId(cwd);
    if (onProgress) {
      onProgress({ message: `Running agy ${summarizeArgsForProgress(fullArgs)}`, phase: "running" });
    }

    let child;
    try {
      child = spawn("agy", fullArgs, { cwd });
    } catch (err) {
      resolve(buildFailureResult(previousId, `Failed to launch agy: ${err.message}`));
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    const settle = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };

    child.stdout?.on("data", (data) => {
      stdout += data.toString();
    });

    child.stderr?.on("data", (data) => {
      const str = data.toString();
      stderr += str;
    });

    child.on("error", (err) => {
      settle(buildFailureResult(previousId, `Failed to launch agy: ${err.message}${stderr ? `\n${stderr}` : ""}`));
    });

    child.on("close", (code, signal) => {
      const envelope = parseAgyJsonEnvelope(stdout);
      const threadId = envelope?.conversationId ?? readLatestConversationId(cwd) ?? previousId ?? null;
      const finalMessage = envelope ? envelope.response : stdout;
      const succeeded = code === 0 && !signal && (!envelope?.status || envelope.status === "SUCCESS") && !envelope?.error;
      const errorMessage = succeeded
        ? null
        : envelope?.error ||
          stderr.trim() ||
          (envelope?.status && envelope.status !== "SUCCESS"
            ? `agy returned status ${envelope.status}`
            : signal
              ? `agy terminated by signal ${signal}`
              : `agy exited with code ${code}`);

      const quotaExhausted =
        !succeeded && isQuotaExhaustedError(`${errorMessage ?? ""}\n${stderr}\n${finalMessage}`);

      settle({
        status: succeeded ? "completed" : "failed",
        exitCode: succeeded ? 0 : code || 1,
        quotaExhausted,
        threadId,
        sourceThreadId: previousId ?? null,
        turnId: null,
        finalMessage,
        reviewText: finalMessage,
        structuredOutput: envelope?.structuredOutput ?? null,
        durationSeconds: envelope?.durationSeconds ?? null,
        numTurns: envelope?.numTurns ?? null,
        usage: envelope?.usage ?? null,
        stderr,
        error: errorMessage ? { message: errorMessage } : null,
        reasoningSummary: [],
        touchedFiles: []
      });
    });
  });
}
