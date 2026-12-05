import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { parseArgs, splitRawArgumentString } from "../plugins/agy/scripts/lib/args.mjs";
import {
  parseStructuredOutput,
  parseAgyJsonEnvelope,
  parseAgyUsageOutput,
  parseAgyModelsOutput,
  selectRecommendedModel,
  buildAgyPrintArgs,
  normalizeEffort,
  isQuotaExhaustedError,
  resolveAgyTranscriptPath,
  readAgyConversationTranscript,
  getAgyUsage,
  getAgyAuthStatus,
  resolveExecutionModel,
  runAppServerTurn,
  buildPersistentTaskThreadName,
  interruptAppServerTurn,
  readOutputSchema,
  capPromptBytes,
  TASK_THREAD_PREFIX
} from "../plugins/agy/scripts/lib/agy.mjs";
import { parseStopReviewOutput } from "../plugins/agy/scripts/stop-review-gate-hook.mjs";
import {
  normalizeReviewResultData,
  renderNativeReviewResult,
  renderUsageReport
} from "../plugins/agy/scripts/lib/render.mjs";

test("parseArgs parses value options, booleans and positionals", () => {
  const { options, positionals } = parseArgs(
    ["--model", "Gemini 3.1 Pro", "--write", "fix", "the", "bug"],
    { valueOptions: ["model"], booleanOptions: ["write"] }
  );
  assert.strictEqual(options.model, "Gemini 3.1 Pro");
  assert.strictEqual(options.write, true);
  assert.deepStrictEqual(positionals, ["fix", "the", "bug"]);
});

test("parseArgs supports --key=value and short aliases", () => {
  const { options } = parseArgs(["--base=main", "-m", "flash"], {
    valueOptions: ["base", "model"],
    aliasMap: { m: "model" }
  });
  assert.strictEqual(options.base, "main");
  assert.strictEqual(options.model, "flash");
});

test("parseArgs throws when a value option is missing its value", () => {
  assert.throws(() => parseArgs(["--model"], { valueOptions: ["model"] }), /Missing value for --model/);
});

test("splitRawArgumentString keeps quoted segments intact", () => {
  assert.deepStrictEqual(
    splitRawArgumentString(`review --model "Claude Sonnet 4.6 (Thinking)" now`),
    ["review", "--model", "Claude Sonnet 4.6 (Thinking)", "now"]
  );
});

test("parseStructuredOutput reads a fenced json block", () => {
  const raw = "prose\n```json\n{\"summary\":\"ok\"}\n```\ntrailing";
  const { parsed, parseError } = parseStructuredOutput(raw);
  assert.strictEqual(parseError, null);
  assert.strictEqual(parsed.summary, "ok");
});

test("parseStructuredOutput parses bare json", () => {
  const { parsed, parseError } = parseStructuredOutput('{"a":1}');
  assert.strictEqual(parseError, null);
  assert.strictEqual(parsed.a, 1);
});

test("parseStructuredOutput returns the fallback on invalid json", () => {
  const fallback = { status: "failed" };
  const { parsed, parseError } = parseStructuredOutput("not json at all", fallback);
  assert.notStrictEqual(parseError, null);
  assert.deepStrictEqual(parsed, fallback);
});

test("buildPersistentTaskThreadName is derived from the prompt", () => {
  assert.strictEqual(buildPersistentTaskThreadName(""), TASK_THREAD_PREFIX);
  assert.ok(buildPersistentTaskThreadName("refactor the db module").startsWith(TASK_THREAD_PREFIX));
});

test("interruptAppServerTurn returns a well-formed result (no crash on cancel)", async () => {
  const result = await interruptAppServerTurn("/tmp", { threadId: "x", turnId: "y" });
  assert.strictEqual(typeof result, "object");
  assert.strictEqual(result.attempted, false);
  assert.strictEqual(result.interrupted, false);
  assert.strictEqual(typeof result.detail, "string");
});

test("readOutputSchema returns null for a missing file", () => {
  assert.strictEqual(readOutputSchema("/no/such/schema.json"), null);
});

test("parseStopReviewOutput blocks on a BLOCK marker", () => {
  const result = parseStopReviewOutput("BLOCK: tests are failing");
  assert.strictEqual(result.ok, false);
  assert.match(result.reason, /tests are failing/);
});

test("parseStopReviewOutput allows on an ALLOW marker", () => {
  assert.strictEqual(parseStopReviewOutput("ALLOW: looks good").ok, true);
});

test("parseStopReviewOutput finds a BLOCK marker on a later line", () => {
  const result = parseStopReviewOutput("Here is my analysis...\nBLOCK: missing null check");
  assert.strictEqual(result.ok, false);
});

test("parseStopReviewOutput fails open on ambiguous or empty output", () => {
  assert.strictEqual(parseStopReviewOutput("the code seems fine to me").ok, true);
  assert.strictEqual(parseStopReviewOutput("").ok, true);
});

test("parseStopReviewOutput keeps the full multiline BLOCK rationale", () => {
  const result = parseStopReviewOutput("BLOCK: missing guard\n- null deref at x.mjs:10\n- no test");
  assert.strictEqual(result.ok, false);
  assert.match(result.reason, /missing guard/);
  assert.match(result.reason, /null deref at x\.mjs:10/);
  assert.match(result.reason, /no test/);
});

test("capPromptBytes leaves small prompts untouched", () => {
  const { prompt, truncated } = capPromptBytes("small prompt", 1000);
  assert.strictEqual(truncated, false);
  assert.strictEqual(prompt, "small prompt");
});

test("capPromptBytes truncates oversized prompts under the byte budget (E2BIG guard)", () => {
  const huge = "A".repeat(500_000);
  const { prompt, truncated } = capPromptBytes(huge, 120_000);
  assert.strictEqual(truncated, true);
  assert.ok(Buffer.byteLength(prompt, "utf8") <= 120_000, "must stay within the byte budget");
  assert.match(prompt, /truncated to fit the CLI argument size limit/);
});

test("review verdict fails closed on casing and approve-with-findings", () => {
  // clean approve
  assert.strictEqual(normalizeReviewResultData({ verdict: "approve", findings: [] }).verdict, "approve");
  // casing variant is not a clean approve
  assert.strictEqual(normalizeReviewResultData({ verdict: "Approve", findings: [] }).verdict, "approve");
  // approve with findings -> needs-attention
  assert.strictEqual(
    normalizeReviewResultData({ verdict: "approve", findings: [{ finding: "bug" }] }).verdict,
    "needs-attention"
  );
  // unknown phrasing -> needs-attention
  assert.strictEqual(normalizeReviewResultData({ verdict: "reject", findings: [] }).verdict, "needs-attention");
  // missing verdict, no findings -> approve
  assert.strictEqual(normalizeReviewResultData({ findings: [] }).verdict, "approve");
});

test("review findings coerce string line numbers and body aliases", () => {
  const { findings } = normalizeReviewResultData({
    findings: [{ finding: "null deref here", file: "x.mjs", line_start: "10", line_end: "12" }]
  });
  assert.strictEqual(findings[0].line_start, 10);
  assert.strictEqual(findings[0].line_end, 12);
  assert.strictEqual(findings[0].body, "null deref here");
  assert.strictEqual(findings[0].file, "x.mjs");
});

test("parseAgyJsonEnvelope parses conversation_id, structured_output, and usage", () => {
  const raw = [
    "warning: something benign",
    JSON.stringify({
      conversation_id: "conv-123",
      status: "SUCCESS",
      response: '{"verdict":"approve","summary":"ok","findings":[],"next_steps":[]}\n',
      structured_output: { verdict: "approve", summary: "ok", findings: [], next_steps: [] },
      duration_seconds: 4.2,
      num_turns: 1,
      usage: { input_tokens: 1000, output_tokens: 50, thinking_tokens: 20, total_tokens: 1050 }
    })
  ].join("\n");
  const env = parseAgyJsonEnvelope(raw);
  assert.strictEqual(env.conversationId, "conv-123");
  assert.strictEqual(env.status, "SUCCESS");
  assert.strictEqual(env.structuredOutput.verdict, "approve");
  assert.strictEqual(env.durationSeconds, 4.2);
  assert.strictEqual(env.usage.total_tokens, 1050);
});

test("parseAgyJsonEnvelope returns null on plain text output", () => {
  assert.strictEqual(parseAgyJsonEnvelope("Just plain markdown output"), null);
});

test("parseAgyUsageOutput parses agy usage --json envelope", () => {
  const sample = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.3505, reset_time: "2026-12-08T13:07:08Z" },
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.948, reset_time: "2026-12-05T17:53:59Z" }
            ]
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }
            ]
          }
        ]
      }
    }
  });
  const parsed = parseAgyUsageOutput(sample);
  assert.strictEqual(parsed.source, "json");
  assert.strictEqual(parsed.gemini.weekly.remainingPercent, 35);
  assert.strictEqual(parsed.gemini.fiveHour.remainingPercent, 95);
  assert.strictEqual(parsed.gemini.lowestPercent, 35);
  assert.strictEqual(parsed.thirdParty.weekly.resetTime, null);
});

test("parseAgyUsageOutput falls back to plain-text agy usage table", () => {
  const raw = [
    "Quota:",
    "Gemini Models          Weekly Limit Remaining     42%   2026-12-08 08:07 -05",
    "Gemini Models          Five Hour Limit Remaining  88%   2026-12-05 12:53 -05"
  ].join("\n");
  const parsed = parseAgyUsageOutput(raw);
  assert.strictEqual(parsed.source, "text");
  assert.strictEqual(parsed.gemini.weekly.remainingPercent, 42);
  assert.strictEqual(parsed.gemini.fiveHour.remainingPercent, 88);
});

test("parseAgyModelsOutput parses both space-padded (TTY) and TSV (piped) output", () => {
  const raw = [
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-medium           Gemini 4 Neon (Medium)",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-hydrogen-high         Gemini 4 Hydrogen (High)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    "claude-opus-5-5-high           Claude Opus 5.5 (High)"
  ].join("\n");
  const models = parseAgyModelsOutput(raw);
  assert.strictEqual(models.length, 6);
  assert.strictEqual(models[0].family, "gemini");
  assert.strictEqual(models[0].tier, "high");
  assert.strictEqual(models[0].label, "Gemini 4 Neon (High)");
  assert.strictEqual(models[4].family, "orchestrator");
  assert.strictEqual(models[5].family, "claude");
});

test("selectRecommendedModel picks Gemini family by taskKind and remaining quota", () => {
  const models = parseAgyModelsOutput([
    "gemini-4-neon-high             Gemini 4 Neon (High)",
    "gemini-4-neon-medium           Gemini 4 Neon (Medium)",
    "gemini-4-neon-low              Gemini 4 Neon (Low)",
    "gemini-4-hydrogen-high         Gemini 4 Hydrogen (High)",
    "gemini-4-hydrogen-medium       Gemini 4 Hydrogen (Medium)",
    "claude-opus-5-5-high           Claude Opus 5.5 (High)"
  ].join("\n"));

  const healthyUsage = {
    gemini: {
      weekly: { remainingPercent: 60 },
      fiveHour: { remainingPercent: 90 },
      lowestPercent: 60
    }
  };
  const tightUsage = {
    gemini: {
      weekly: { remainingPercent: 8 },
      fiveHour: { remainingPercent: 80 },
      lowestPercent: 8
    }
  };

  // Adversarial + healthy quota -> top reasoning Gemini high (never Claude)
  const adv = selectRecommendedModel({ models, usage: healthyUsage, taskKind: "adversarial-review" });
  assert.strictEqual(adv.model, "gemini-4-hydrogen-high");
  assert.strictEqual(adv.quotaWarning, null);

  // Standard review + healthy quota -> balanced Gemini medium
  const rev = selectRecommendedModel({ models, usage: healthyUsage, taskKind: "review" });
  assert.strictEqual(rev.model, "gemini-4-neon-medium");

  // Stop-gate uses medium when quota is comfortable, drops to low when moderate/tight
  const gateHealthy = selectRecommendedModel({ models, usage: healthyUsage, taskKind: "stop-gate" });
  assert.strictEqual(gateHealthy.model, "gemini-4-neon-medium");
  const gateModerate = selectRecommendedModel({
    models,
    usage: { gemini: { weekly: { remainingPercent: 25 }, fiveHour: { remainingPercent: 80 }, lowestPercent: 25 } },
    taskKind: "stop-gate"
  });
  assert.strictEqual(gateModerate.model, "gemini-4-neon-low");

  // Explicit --effort steers auto-selected tier (e.g. max -> xhigh -> falls back to high)
  const effortMax = selectRecommendedModel({ models, usage: healthyUsage, taskKind: "review", effort: "max" });
  assert.strictEqual(effortMax.model, "gemini-4-hydrogen-high");

  // Critically low quota -> downgrades to low and emits warning
  const tight = selectRecommendedModel({ models, usage: tightUsage, taskKind: "adversarial-review" });
  assert.strictEqual(tight.model, "gemini-4-neon-low");
  assert.strictEqual(tight.exhausted, false);
  assert.ok(tight.quotaWarning && /8%/.test(tight.quotaWarning));

  // Exhausted quota (0%) -> flags exhausted with reset time
  const zeroUsage = {
    gemini: {
      weekly: { remainingPercent: 0, resetTime: "2026-12-08T13:07:08Z" },
      fiveHour: { remainingPercent: 50, resetTime: "2026-12-05T17:53:59Z" },
      lowestPercent: 0
    }
  };
  const exhausted = selectRecommendedModel({ models, usage: zeroUsage, taskKind: "review" });
  assert.strictEqual(exhausted.exhausted, true);
  assert.match(exhausted.exhaustedMessage, /2026-12-08T13:07:08Z/);

  // Strictly cross-family: never falls back to Claude when no Gemini models exist
  const claudeOnly = parseAgyModelsOutput("claude-opus-5-5-high\tClaude Opus 5.5 (High)");
  const none = selectRecommendedModel({ models: claudeOnly, usage: healthyUsage, taskKind: "review" });
  assert.strictEqual(none.model, null);
});

test("buildAgyPrintArgs uses --print=<prompt>, --json-schema, skips redundant --effort, and supports legacy mode", () => {
  // Model already ends in -high, so redundant `--effort high` is omitted
  const args = buildAgyPrintArgs("/repo", {
    prompt: "--- a/file.js\n+++ b/file.js",
    model: "gemini-4-hydrogen-high",
    effort: "HIGH",
    sandbox: "read-only",
    outputSchemaPath: "/tmp/schema.json"
  });
  assert.ok(args.includes("--output-format") && args.includes("json"));
  assert.ok(args.includes("--json-schema") && args.includes("/tmp/schema.json"));
  assert.ok(!args.includes("--effort"));
  assert.ok(args.includes("--disable-slash-commands"));
  assert.ok(!args.includes("accept-edits"));
  assert.strictEqual(args[args.length - 1], "--print=--- a/file.js\n+++ b/file.js");

  // Non-redundant effort (e.g. max on a -high model) is forwarded
  const maxArgs = buildAgyPrintArgs("/repo", {
    prompt: "hello",
    model: "gemini-4-hydrogen-high",
    effort: "max",
    sandbox: "read-only"
  });
  assert.ok(maxArgs.includes("--effort") && maxArgs.includes("max"));

  // Legacy mode drops modern flags and uses -p
  const legacyArgs = buildAgyPrintArgs("/repo", {
    prompt: "hello",
    model: "gemini-4-neon-medium",
    effort: "high",
    sandbox: "read-only",
    outputSchemaPath: "/tmp/schema.json",
    legacy: true
  });
  assert.ok(!legacyArgs.includes("--output-format"));
  assert.ok(!legacyArgs.includes("--json-schema"));
  assert.ok(!legacyArgs.includes("--disable-slash-commands"));
  assert.ok(!legacyArgs.includes("--effort"));
  assert.ok(legacyArgs.includes("-p") && legacyArgs.includes("hello"));
});

test("parseAgyJsonEnvelope rejects structured_output: null and extracts envelope error", () => {
  assert.strictEqual(parseAgyJsonEnvelope('{"structured_output":null}'), null);
  const errEnv = parseAgyJsonEnvelope(
    JSON.stringify({
      conversation_id: "conv-err",
      status: "ERROR",
      response: "",
      error: { message: "5-hour usage limit reached" }
    })
  );
  assert.strictEqual(errEnv.conversationId, "conv-err");
  assert.strictEqual(errEnv.status, "ERROR");
  assert.strictEqual(errEnv.error, "5-hour usage limit reached");
});

function withFakeAgy(scriptBody, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fake-bin-"));
  const binPath = path.join(dir, "agy");
  fs.writeFileSync(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${prevPath}`;
  const cleanup = () => {
    process.env.PATH = prevPath;
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    const result = fn(dir);
    if (result && typeof result.then === "function") {
      return result.finally(cleanup);
    }
    cleanup();
    return result;
  } catch (err) {
    cleanup();
    throw err;
  }
}

test("fake agy end-to-end: JSON envelope, ERROR status, legacy flag retry, and usage fallback", async () => {
  const fakeScript = `
    const args = process.argv.slice(2);
    if (args[0] === "--version") {
      console.log("1.5.25");
      process.exit(0);
    }
    if (args[0] === "models") {
      console.log("gemini-4-neon-medium\\tGemini 4 Neon (Medium)");
      console.log("gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)");
      console.log("gemini-4-neon-low\\tGemini 4 Neon (Low)");
      process.exit(0);
    }
    if (args[0] === "usage") {
      if (args.includes("--json") && process.env.FAKE_LEGACY_USAGE === "1") {
        console.error("Error: flags provided but not defined: -json");
        process.exit(2);
      }
      if (args.includes("--json")) {
        const pct = Number(process.env.FAKE_WEEKLY_FRAC ?? "0.4");
        console.log(JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [{
                name: "Gemini Models",
                buckets: [
                  { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: pct, reset_time: "2026-12-08T13:07:08Z" },
                  { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-05T17:53:59Z" }
                ]
              }]
            }
          }
        }));
        process.exit(0);
      }
      console.log("Quota:\\nGemini Models  Weekly Limit Remaining  40%  2026-12-08 08:07 -05\\nGemini Models  Five Hour Limit Remaining  90%  2026-12-05 12:53 -05");
      process.exit(0);
    }
    if (process.env.FAKE_LEGACY_PRINT === "1" && args.includes("--output-format")) {
      console.error("flag provided but not defined: -output-format");
      process.exit(2);
    }
    if (process.env.FAKE_LEGACY_PRINT === "1") {
      console.log("legacy plain text response");
      process.exit(0);
    }
    if (process.env.FAKE_STATUS_ERROR === "1") {
      console.log(JSON.stringify({
        conversation_id: "conv-fail-1",
        status: "ERROR",
        response: "",
        error: "quota exceeded on server"
      }));
      process.exit(0);
    }
    console.log(JSON.stringify({
      conversation_id: "conv-ok-99",
      status: "SUCCESS",
      response: '{"verdict":"approve","summary":"clean","findings":[],"next_steps":[]}',
      structured_output: { verdict: "approve", summary: "clean", findings: [], next_steps: [] },
      duration_seconds: 1.5,
      num_turns: 1,
      usage: { total_tokens: 500, thinking_tokens: 50 }
    }));
  `;

  await withFakeAgy(fakeScript, async (tmpDir) => {
    // 1. Happy-path JSON envelope + structured_output + exact conversation_id
    const ok = await runAppServerTurn(tmpDir, { prompt: "review this", sandbox: "read-only" });
    assert.strictEqual(ok.status, "completed");
    assert.strictEqual(ok.threadId, "conv-ok-99");
    assert.strictEqual(ok.structuredOutput.verdict, "approve");
    assert.strictEqual(ok.usage.total_tokens, 500);

    // 2. Exit 0 with status: "ERROR" surfaces envelope error message
    process.env.FAKE_STATUS_ERROR = "1";
    const errRes = await runAppServerTurn(tmpDir, { prompt: "review this", sandbox: "read-only" });
    delete process.env.FAKE_STATUS_ERROR;
    assert.strictEqual(errRes.status, "failed");
    assert.strictEqual(errRes.exitCode, 1);
    assert.match(errRes.error.message, /quota exceeded on server/);

    // 3. Legacy agy without --output-format retries automatically and succeeds
    process.env.FAKE_LEGACY_PRINT = "1";
    const legacyRes = await runAppServerTurn(tmpDir, { prompt: "review this", sandbox: "read-only" });
    delete process.env.FAKE_LEGACY_PRINT;
    assert.strictEqual(legacyRes.status, "completed");
    assert.match(legacyRes.finalMessage, /legacy plain text response/);

    // 4. getAgyUsage --json -> text fallback
    process.env.FAKE_LEGACY_USAGE = "1";
    const usageFallback = getAgyUsage(tmpDir);
    delete process.env.FAKE_LEGACY_USAGE;
    assert.strictEqual(usageFallback.ok, true);
    assert.strictEqual(usageFallback.usage.source, "text");
    assert.strictEqual(usageFallback.usage.gemini.weekly.remainingPercent, 40);

    // 5. getAgyAuthStatus verifies live auth via agy usage
    const auth = await getAgyAuthStatus(tmpDir);
    assert.strictEqual(auth.loggedIn, true);
    assert.strictEqual(auth.verified, true);
    assert.strictEqual(auth.source, "agy-usage");

    // 6. resolveExecutionModel picks Gemini high for adversarial-review when quota is 40%
    const resolved = resolveExecutionModel(tmpDir, { taskKind: "adversarial-review" });
    assert.strictEqual(resolved.model, "gemini-4-hydrogen-high");
    assert.strictEqual(resolved.autoSelected, true);

    // 7. End-to-end companion CLI `usage --json` and exhausted quota fail-fast on `task`
    const companionPath = path.resolve("plugins/agy/scripts/agy-companion.mjs");
    const usageCli = spawnSync(process.execPath, [companionPath, "usage", "--json", "--cwd", tmpDir], {
      encoding: "utf8",
      env: process.env
    });
    assert.strictEqual(usageCli.status, 0);
    const usagePayload = JSON.parse(usageCli.stdout);
    assert.strictEqual(usagePayload.usageOk, true);
    assert.strictEqual(usagePayload.recommendations["adversarial-review"].model, "gemini-4-hydrogen-high");

    const exhaustedCli = spawnSync(process.execPath, [companionPath, "task", "--cwd", tmpDir, "hello"], {
      encoding: "utf8",
      env: { ...process.env, FAKE_WEEKLY_FRAC: "0" }
    });
    assert.strictEqual(exhaustedCli.status, 2);
    assert.match(exhaustedCli.stdout, /# Agy Quota Exhausted — Claude Code Takeover/);
    assert.match(exhaustedCli.stdout, /2026-12-08T13:07:08Z/);

    // 8. Mid-run quota exhaustion automatically reads Agy's transcript.jsonl for Claude takeover
    const brainRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-brain-"));
    try {
      const convDir = path.join(brainRoot, "conv-fail-1");
      const logsDir = path.join(convDir, ".system_generated", "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(path.join(convDir, "plan.md"), "# Plan\n");
      fs.writeFileSync(
        path.join(logsDir, "transcript.jsonl"),
        [
          JSON.stringify({
            type: "USER_INPUT",
            source: "USER_EXPLICIT",
            content: "<USER_REQUEST>\nRefactor auth middleware\n</USER_REQUEST><ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>"
          }),
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            model: "gemini-4-hydrogen-high",
            thinking: "Already updated src/auth.mjs; next step is updating tests/auth.test.mjs",
            tool_calls: [
              { name: "edit_file", args: { Path: '"/repo/src/auth.mjs"' } },
              { name: "run_command", args: { toolSummary: '"Run auth tests"' } }
            ]
          }),
          JSON.stringify({
            type: "ERROR_MESSAGE",
            error: "5-hour usage limit reached"
          })
        ].join("\n")
      );

      const midRunQuota = spawnSync(process.execPath, [companionPath, "task", "--cwd", tmpDir, "continue auth"], {
        encoding: "utf8",
        env: { ...process.env, FAKE_STATUS_ERROR: "1", AGY_BRAIN_DIR: brainRoot }
      });
      assert.strictEqual(midRunQuota.status, 2);
      assert.match(midRunQuota.stdout, /# Agy Quota Exhausted — Claude Code Takeover/);
      assert.match(midRunQuota.stdout, /Refactor auth middleware/);
      assert.match(midRunQuota.stdout, /\/repo\/src\/auth\.mjs/);
      assert.match(midRunQuota.stdout, /Already updated src\/auth\.mjs/);
      assert.match(midRunQuota.stdout, /plan\.md/);

      // 9. Explicit `takeover <conversation-id>` command pulls full Agy transcript on demand
      const takeoverCli = spawnSync(process.execPath, [companionPath, "takeover", "conv-fail-1", "--cwd", tmpDir], {
        encoding: "utf8",
        env: { ...process.env, AGY_BRAIN_DIR: brainRoot }
      });
      assert.strictEqual(takeoverCli.status, 0);
      assert.match(takeoverCli.stdout, /# Agy Takeover — Conversation Context for Claude Code/);
      assert.match(takeoverCli.stdout, /Refactor auth middleware/);
      assert.match(takeoverCli.stdout, /Last Agy model: gemini-4-hydrogen-high/);
    } finally {
      fs.rmSync(brainRoot, { recursive: true, force: true });
    }
  });
});

test("isQuotaExhaustedError and resolveAgyTranscriptPath validate inputs safely", () => {
  assert.strictEqual(isQuotaExhaustedError("5-hour usage limit reached"), true);
  assert.strictEqual(isQuotaExhaustedError("HTTP 429 RESOURCE_EXHAUSTED"), true);
  assert.strictEqual(isQuotaExhaustedError("syntax error in file.js"), false);

  assert.strictEqual(resolveAgyTranscriptPath("../etc/passwd"), null);
  assert.strictEqual(resolveAgyTranscriptPath("conv/sub"), null);
  assert.ok(resolveAgyTranscriptPath("535459c1-6456-4cd2-b83c-13af4655c4ae")?.endsWith("transcript.jsonl"));
});

test("readAgyConversationTranscript truncates huge transcripts while preserving first turn and tail", () => {
  const brainRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-brain-trunc-"));
  try {
    const logsDir = path.join(brainRoot, "conv-big", ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const lines = [
      JSON.stringify({ type: "USER_INPUT", content: "<USER_REQUEST>INITIAL_GOAL_MARKER</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "MIDDLE_NOISE_".repeat(500) }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "FINAL_STATE_MARKER" })
    ];
    fs.writeFileSync(path.join(logsDir, "transcript.jsonl"), lines.join("\n"));

    const res = readAgyConversationTranscript("conv-big", { brainRoot, maxChars: 2500 });
    assert.strictEqual(res.found, true);
    assert.strictEqual(res.truncated, true);
    assert.match(res.digest, /INITIAL_GOAL_MARKER/);
    assert.match(res.digest, /FINAL_STATE_MARKER/);
    assert.match(res.digest, /middle of Agy transcript truncated/);
  } finally {
    fs.rmSync(brainRoot, { recursive: true, force: true });
  }
});

test("normalizeEffort rejects invalid values", () => {
  assert.strictEqual(normalizeEffort("Medium"), "medium");
  assert.strictEqual(normalizeEffort(null), null);
  assert.throws(() => normalizeEffort("turbo"), /Invalid --effort/);
});

test("renderNativeReviewResult treats status 'completed' with empty stdout as success and renders telemetry", () => {
  const out = renderNativeReviewResult(
    { status: "completed", stdout: "", stderr: "" },
    {
      reviewLabel: "Review",
      targetLabel: "working tree",
      model: "gemini-4-neon-medium",
      modelReason: "auto",
      durationSeconds: 3.4,
      usage: { total_tokens: 12000, thinking_tokens: 400 }
    }
  );
  assert.match(out, /completed without any stdout output/);
  assert.doesNotMatch(out, /Agy review failed/);
  assert.match(out, /Model: gemini-4-neon-medium \(auto\)/);
  assert.match(out, /Stats: 3\.4s · 12,000 tokens \(400 thinking\)/);
});

test("renderUsageReport renders quota and recommendations", () => {
  const text = renderUsageReport({
    usageOk: true,
    usage: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [{ name: "Weekly Limit Remaining", remainingPercent: 35, resetTime: "2026-12-08T13:07:08Z" }]
        }
      ]
    },
    recommendations: {
      review: { model: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", reason: "auto", quotaWarning: null }
    },
    models: [{ id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", family: "gemini", tier: "medium" }]
  });
  assert.match(text, /Gemini Models/);
  assert.match(text, /35% remaining/);
  assert.match(text, /`review`: gemini-4-neon-medium/);
});
