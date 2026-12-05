function severityRank(severity) {
  switch (severity) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    default:
      return 3;
  }
}

function formatLineRange(finding) {
  if (!finding.line_start) {
    return "";
  }
  if (!finding.line_end || finding.line_end === finding.line_start) {
    return `:${finding.line_start}`;
  }
  return `:${finding.line_start}-${finding.line_end}`;
}

// agy cannot enforce an output schema, so the model may return a JSON object
// that only approximates our shape. Accept anything with a `findings` array and
// fill in the rest, rather than rejecting the whole review to raw text.
function validateReviewResultShape(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return "Expected a top-level JSON object.";
  }
  if (!Array.isArray(data.findings)) {
    return "Missing array `findings`.";
  }
  return null;
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

// LLMs often emit numbers as strings ("10"); coerce before validating so line
// coordinates aren't silently dropped.
function toPositiveInt(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function normalizeReviewFinding(finding, index) {
  const source = finding && typeof finding === "object" && !Array.isArray(finding) ? finding : {};
  const lineStart = toPositiveInt(source.line_start);
  const lineEndRaw = toPositiveInt(source.line_end);
  const lineEnd = lineEndRaw && (!lineStart || lineEndRaw >= lineStart) ? lineEndRaw : lineStart;

  // Accept common field-name drift: `finding`/`description`/`detail` for body.
  const body = firstNonEmptyString(source.body, source.finding, source.description, source.detail);
  const title = firstNonEmptyString(source.title) || (body ? body.split(/[.!?\n]/, 1)[0].slice(0, 80) : `Finding ${index + 1}`);

  return {
    severity: firstNonEmptyString(source.severity) || "medium",
    title,
    body: body || "No details provided.",
    file: firstNonEmptyString(source.file) || "unknown",
    line_start: lineStart,
    line_end: lineEnd,
    recommendation: firstNonEmptyString(source.recommendation)
  };
}

// Reconcile the verdict against the findings so we never approve while findings
// exist (case-insensitive), and never flag when the model both cleared the change
// and reported nothing. An explicit non-approve verdict is trusted as-is.
function deriveVerdict(data) {
  const verdict = firstNonEmptyString(data.verdict).toLowerCase();
  const hasFindings = Array.isArray(data.findings) && data.findings.length > 0;
  if (hasFindings) {
    return "needs-attention";
  }
  return verdict === "" || verdict === "approve" ? "approve" : "needs-attention";
}

export function normalizeReviewResultData(data) {
  const findings = Array.isArray(data.findings) ? data.findings : [];
  const nextSteps = Array.isArray(data.next_steps) ? data.next_steps : [];
  return {
    verdict: deriveVerdict(data),
    summary: firstNonEmptyString(data.summary) || "(no summary provided)",
    findings: findings.map((finding, index) => normalizeReviewFinding(finding, index)),
    next_steps: nextSteps
      .filter((step) => typeof step === "string" && step.trim())
      .map((step) => step.trim())
  };
}

function isStructuredReviewStoredResult(storedJob) {
  const result = storedJob?.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }
  return (
    Object.prototype.hasOwnProperty.call(result, "result") ||
    Object.prototype.hasOwnProperty.call(result, "parseError")
  );
}

function formatJobLine(job) {
  const parts = [job.id, `${job.status || "unknown"}`];
  if (job.kindLabel) {
    parts.push(job.kindLabel);
  }
  if (job.title) {
    parts.push(job.title);
  }
  return parts.join(" | ");
}

function escapeMarkdownCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function formatAgyResumeCommand(job) {
  if (!job?.threadId) {
    return null;
  }
  return `agy --conversation ${job.threadId}`;
}

function appendActiveJobsTable(lines, jobs) {
  lines.push("Active jobs:");
  lines.push("| Job | Kind | Status | Phase | Elapsed | Agy Session ID | Summary | Actions |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const job of jobs) {
    const actions = [`/agy:status ${job.id}`];
    if (job.status === "queued" || job.status === "running") {
      actions.push(`/agy:cancel ${job.id}`);
    }
    lines.push(
      `| ${escapeMarkdownCell(job.id)} | ${escapeMarkdownCell(job.kindLabel)} | ${escapeMarkdownCell(job.status)} | ${escapeMarkdownCell(job.phase ?? "")} | ${escapeMarkdownCell(job.elapsed ?? "")} | ${escapeMarkdownCell(job.threadId ?? "")} | ${escapeMarkdownCell(job.summary ?? "")} | ${actions.map((action) => `\`${action}\``).join("<br>")} |`
    );
  }
}

function pushJobDetails(lines, job, options = {}) {
  lines.push(`- ${formatJobLine(job)}`);
  if (job.summary) {
    lines.push(`  Summary: ${job.summary}`);
  }
  if (job.phase) {
    lines.push(`  Phase: ${job.phase}`);
  }
  if (options.showElapsed && job.elapsed) {
    lines.push(`  Elapsed: ${job.elapsed}`);
  }
  if (options.showDuration && job.duration) {
    lines.push(`  Duration: ${job.duration}`);
  }
  if (job.threadId) {
    lines.push(`  Agy session ID: ${job.threadId}`);
  }
  const resumeCommand = formatAgyResumeCommand(job);
  if (resumeCommand) {
    lines.push(`  Resume in Agy: ${resumeCommand}`);
  }
  if (job.logFile && options.showLog) {
    lines.push(`  Log: ${job.logFile}`);
  }
  if ((job.status === "queued" || job.status === "running") && options.showCancelHint) {
    lines.push(`  Cancel: /agy:cancel ${job.id}`);
  }
  if (job.status !== "queued" && job.status !== "running" && options.showResultHint) {
    lines.push(`  Result: /agy:result ${job.id}`);
  }
  if (job.status !== "queued" && job.status !== "running" && job.jobClass === "task" && job.write && options.showReviewHint) {
    lines.push("  Review changes: /agy:review --wait");
    lines.push("  Stricter review: /agy:adversarial-review --wait");
  }
  if (job.progressPreview?.length) {
    lines.push("  Progress:");
    for (const line of job.progressPreview) {
      lines.push(`    ${line}`);
    }
  }
}

function appendReasoningSection(lines, reasoningSummary) {
  if (!Array.isArray(reasoningSummary) || reasoningSummary.length === 0) {
    return;
  }

  lines.push("", "Reasoning:");
  for (const section of reasoningSummary) {
    lines.push(`- ${section}`);
  }
}

function formatTelemetryLine(meta = {}) {
  const parts = [];
  if (typeof meta.durationSeconds === "number" && Number.isFinite(meta.durationSeconds)) {
    parts.push(`${meta.durationSeconds.toFixed(1)}s`);
  }
  const usage = meta.usage;
  if (usage && typeof usage === "object") {
    const total = typeof usage.total_tokens === "number" ? usage.total_tokens : null;
    const thinking = typeof usage.thinking_tokens === "number" && usage.thinking_tokens > 0 ? usage.thinking_tokens : null;
    if (total != null) {
      parts.push(
        thinking != null
          ? `${total.toLocaleString("en-US")} tokens (${thinking.toLocaleString("en-US")} thinking)`
          : `${total.toLocaleString("en-US")} tokens`
      );
    }
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function appendReviewHeaderMeta(lines, meta = {}) {
  if (meta.model) {
    const modelNote = meta.modelReason ? `${meta.model} (${meta.modelReason})` : meta.model;
    lines.push(`Model: ${modelNote}`);
  }
  const telemetry = formatTelemetryLine(meta);
  if (telemetry) {
    lines.push(`Stats: ${telemetry}`);
  }
  if (meta.quotaWarning) {
    lines.push(`Quota warning: ${meta.quotaWarning}`);
  }
}

export function renderSetupReport(report) {
  const lines = [
    "# Agy Setup",
    "",
    `Status: ${report.ready ? "ready" : "needs attention"}`,
    "",
    "Checks:",
    `- node: ${report.node.detail}`,
    `- npm: ${report.npm.detail}`,
    `- agy: ${report.agy.detail}`,
    `- auth: ${report.auth.detail}`,
    `- session runtime: ${report.sessionRuntime.label}`,
    `- review gate: ${report.reviewGateEnabled ? "enabled" : "disabled"}`
  ];

  if (report.geminiModelsCount != null) {
    lines.push(`- gemini models: ${report.geminiModelsCount} available`);
  }
  if (report.usage?.gemini) {
    const g = report.usage.gemini;
    const fiveH = g.fiveHour?.remainingPercent != null ? `${g.fiveHour.remainingPercent}%` : "n/a";
    const weekly = g.weekly?.remainingPercent != null ? `${g.weekly.remainingPercent}%` : "n/a";
    lines.push(`- gemini quota: 5h ${fiveH} remaining · weekly ${weekly} remaining`);
  }
  lines.push("");

  if (report.actionsTaken.length > 0) {
    lines.push("Actions taken:");
    for (const action of report.actionsTaken) {
      lines.push(`- ${action}`);
    }
    lines.push("");
  }

  if (report.nextSteps.length > 0) {
    lines.push("Next steps:");
    for (const step of report.nextSteps) {
      lines.push(`- ${step}`);
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderUsageReport(report) {
  const lines = ["# Agy Quota & Models", ""];

  if (!report.usageOk) {
    lines.push(`Quota: unavailable (${report.usageError || "could not run agy usage"})`, "");
  } else {
    lines.push("Quota:");
    for (const group of report.usage.groups ?? []) {
      lines.push(`- **${group.name}**`);
      for (const bucket of group.buckets ?? []) {
        const pct = bucket.remainingPercent != null ? `${bucket.remainingPercent}%` : "n/a";
        const reset = bucket.resetTime ? ` (resets ${bucket.resetTime})` : "";
        const extra = bucket.description ? ` — ${bucket.description}` : "";
        lines.push(`  - ${bucket.name}: ${pct} remaining${reset}${extra}`);
      }
    }
    lines.push("");
  }

  if (report.recommendations) {
    lines.push("Recommended auto-selected Gemini models right now:");
    for (const [kind, rec] of Object.entries(report.recommendations)) {
      const modelDisplay = rec.model ? `${rec.model}${rec.label ? ` — ${rec.label}` : ""}` : "(agy default)";
      lines.push(`- \`${kind}\`: ${modelDisplay} [${rec.reason}]`);
    }
    const warning = Object.values(report.recommendations).find((rec) => rec.quotaWarning)?.quotaWarning;
    if (warning) {
      lines.push("", `Warning: ${warning}`);
    }
    lines.push("");
  }

  if (Array.isArray(report.models) && report.models.length > 0) {
    const geminiModels = report.models.filter((m) => m.family === "gemini");
    const otherModels = report.models.filter((m) => m.family !== "gemini");
    if (geminiModels.length > 0) {
      lines.push("Available Gemini models:");
      for (const model of geminiModels) {
        lines.push(`- \`${model.id}\` (${model.label})`);
      }
      lines.push("");
    }
    if (otherModels.length > 0) {
      lines.push(`Other models (${otherModels.length}): ${otherModels.map((m) => `\`${m.id}\``).join(", ")}`);
    }
  } else if (report.modelsError) {
    lines.push(`Models: unavailable (${report.modelsError})`);
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderReviewResult(parsedResult, meta) {
  if (!parsedResult.parsed) {
    const lines = [
      `# Agy ${meta.reviewLabel}`,
      "",
      "Agy did not return valid structured JSON.",
      "",
      `- Parse error: ${parsedResult.parseError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", "```text", parsedResult.rawOutput, "```");
    }

    appendReasoningSection(lines, meta.reasoningSummary ?? parsedResult.reasoningSummary);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const validationError = validateReviewResultShape(parsedResult.parsed);
  if (validationError) {
    const lines = [
      `# Agy ${meta.reviewLabel}`,
      "",
      `Target: ${meta.targetLabel}`,
      "Agy returned JSON with an unexpected review shape.",
      "",
      `- Validation error: ${validationError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", "```text", parsedResult.rawOutput, "```");
    }

    appendReasoningSection(lines, meta.reasoningSummary ?? parsedResult.reasoningSummary);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const data = normalizeReviewResultData(parsedResult.parsed);
  const findings = [...data.findings].sort((left, right) => severityRank(left.severity) - severityRank(right.severity));
  const lines = [
    `# Agy ${meta.reviewLabel}`,
    "",
    `Target: ${meta.targetLabel}`,
    `Verdict: ${data.verdict}`
  ];
  appendReviewHeaderMeta(lines, meta);
  lines.push("", data.summary, "");

  if (findings.length === 0) {
    lines.push("No material findings.");
  } else {
    lines.push("Findings:");
    for (const finding of findings) {
      const lineSuffix = formatLineRange(finding);
      lines.push(`- [${finding.severity}] ${finding.title} (${finding.file}${lineSuffix})`);
      lines.push(`  ${finding.body}`);
      if (finding.recommendation) {
        lines.push(`  Recommendation: ${finding.recommendation}`);
      }
    }
  }

  if (data.next_steps.length > 0) {
    lines.push("", "Next steps:");
    for (const step of data.next_steps) {
      lines.push(`- ${step}`);
    }
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderNativeReviewResult(result, meta) {
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  const lines = [
    `# Agy ${meta.reviewLabel}`,
    "",
    `Target: ${meta.targetLabel}`
  ];
  appendReviewHeaderMeta(lines, meta);
  lines.push("");

  const isSuccess = result.status === "completed" || result.status === 0;
  if (stdout) {
    lines.push(stdout);
  } else if (isSuccess) {
    lines.push("Agy review completed without any stdout output.");
  } else {
    lines.push("Agy review failed.");
  }

  if (stderr) {
    lines.push("", "stderr:", "", "```text", stderr, "```");
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderTaskResult(parsedResult, meta) {
  const rawOutput = typeof parsedResult?.rawOutput === "string" ? parsedResult.rawOutput : "";
  if (rawOutput) {
    return rawOutput.endsWith("\n") ? rawOutput : `${rawOutput}\n`;
  }

  const message = String(parsedResult?.failureMessage ?? "").trim() || "Agy did not return a final message.";
  return `${message}\n`;
}

export function renderStatusReport(report) {
  const lines = [
    "# Agy Status",
    "",
    `Session runtime: ${report.sessionRuntime.label}`,
    `Review gate: ${report.config.stopReviewGate ? "enabled" : "disabled"}`,
    ""
  ];

  if (report.running.length > 0) {
    appendActiveJobsTable(lines, report.running);
    lines.push("");
    lines.push("Live details:");
    for (const job of report.running) {
      pushJobDetails(lines, job, {
        showElapsed: true,
        showLog: true
      });
    }
    lines.push("");
  }

  if (report.latestFinished) {
    lines.push("Latest finished:");
    pushJobDetails(lines, report.latestFinished, {
      showDuration: true,
      showLog: report.latestFinished.status === "failed"
    });
    lines.push("");
  }

  if (report.recent.length > 0) {
    lines.push("Recent jobs:");
    for (const job of report.recent) {
      pushJobDetails(lines, job, {
        showDuration: true,
        showLog: job.status === "failed"
      });
    }
    lines.push("");
  } else if (report.running.length === 0 && !report.latestFinished) {
    lines.push("No jobs recorded yet.", "");
  }

  if (report.needsReview) {
    lines.push("The stop-time review gate is enabled.");
    lines.push("Ending the session will trigger a fresh Agy adversarial review and block if it finds issues.");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderJobStatusReport(job) {
  const lines = ["# Agy Job Status", ""];
  pushJobDetails(lines, job, {
    showElapsed: job.status === "queued" || job.status === "running",
    showDuration: job.status !== "queued" && job.status !== "running",
    showLog: true,
    showCancelHint: true,
    showResultHint: true,
    showReviewHint: true
  });
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderStoredJobResult(job, storedJob) {
  const threadId = storedJob?.threadId ?? job.threadId ?? null;
  const resumeCommand = threadId ? `agy --conversation ${threadId}` : null;
  if (isStructuredReviewStoredResult(storedJob) && storedJob?.rendered) {
    const output = storedJob.rendered.endsWith("\n") ? storedJob.rendered : `${storedJob.rendered}\n`;
    if (!threadId) {
      return output;
    }
    return `${output}\nAgy session ID: ${threadId}\nResume in Agy: ${resumeCommand}\n`;
  }

  const rawOutput =
    (typeof storedJob?.result?.rawOutput === "string" && storedJob.result.rawOutput) ||
    (typeof storedJob?.result?.agy?.stdout === "string" && storedJob.result.agy.stdout) ||
    "";
  if (rawOutput) {
    const output = rawOutput.endsWith("\n") ? rawOutput : `${rawOutput}\n`;
    if (!threadId) {
      return output;
    }
    return `${output}\nAgy session ID: ${threadId}\nResume in Agy: ${resumeCommand}\n`;
  }

  if (storedJob?.rendered) {
    const output = storedJob.rendered.endsWith("\n") ? storedJob.rendered : `${storedJob.rendered}\n`;
    if (!threadId) {
      return output;
    }
    return `${output}\nAgy session ID: ${threadId}\nResume in Agy: ${resumeCommand}\n`;
  }

  const lines = [
    `# ${job.title ?? "Agy Result"}`,
    "",
    `Job: ${job.id}`,
    `Status: ${job.status}`
  ];

  if (threadId) {
    lines.push(`Agy session ID: ${threadId}`);
    lines.push(`Resume in Agy: ${resumeCommand}`);
  }

  if (job.summary) {
    lines.push(`Summary: ${job.summary}`);
  }

  if (job.errorMessage) {
    lines.push("", job.errorMessage);
  } else if (storedJob?.errorMessage) {
    lines.push("", storedJob.errorMessage);
  } else {
    lines.push("", "No captured result payload was stored for this job.");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderCancelReport(job) {
  const lines = [
    "# Agy Cancel",
    "",
    `Cancelled ${job.id}.`,
    ""
  ];

  if (job.title) {
    lines.push(`- Title: ${job.title}`);
  }
  if (job.summary) {
    lines.push(`- Summary: ${job.summary}`);
  }
  lines.push("- Check `/agy:status` for the updated queue.");

  return `${lines.join("\n").trimEnd()}\n`;
}

function appendTranscriptDetails(lines, transcript) {
  if (!transcript) {
    return;
  }
  if (transcript.conversationId) {
    lines.push(`Agy conversation ID: ${transcript.conversationId}`);
  }
  if (transcript.model) {
    lines.push(`Last Agy model: ${transcript.model}`);
  }
  if (transcript.transcriptPath) {
    lines.push(`Full transcript JSONL: ${transcript.transcriptPath}`);
  }
  if (Array.isArray(transcript.touchedFiles) && transcript.touchedFiles.length > 0) {
    lines.push("", "Files touched by Agy:");
    for (const file of transcript.touchedFiles) {
      lines.push(`- ${file}`);
    }
  }
  if (Array.isArray(transcript.artifacts) && transcript.artifacts.length > 0) {
    lines.push("", "Agy artifacts:");
    for (const artifact of transcript.artifacts) {
      lines.push(`- ${artifact}`);
    }
  }
  if (transcript.found && transcript.digest) {
    lines.push("", "## Agy Conversation Transcript", "", transcript.digest);
  }
}

export function renderQuotaHandoffReport(handoff) {
  const lines = [
    "# Agy Quota Exhausted — Claude Code Takeover",
    "",
    `Reason: ${handoff.reason || "Agy quota limit reached."}`
  ];

  if (handoff.phase) {
    lines.push(`Stopped during: ${handoff.phase}`);
  }

  appendTranscriptDetails(lines, handoff.transcript);

  if (!handoff.transcript?.found) {
    lines.push("", "No prior Agy conversation transcript was found for this run; Claude Code can proceed directly with the user's request.");
  }

  lines.push(
    "",
    "## Next Action for Claude Code",
    "Agy stopped because Gemini quota is exhausted. Take over and continue this work directly in Claude Code using the full Agy context above (and inspect the transcript JSONL file directly if you need raw tool outputs)."
  );

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderTakeoverReport(report) {
  const lines = ["# Agy Takeover — Conversation Context for Claude Code", ""];

  if (!report.transcript?.found) {
    lines.push(
      `Could not find an Agy transcript for "${report.reference || "this workspace"}".`,
      report.transcript?.transcriptPath ? `Checked: ${report.transcript.transcriptPath}` : ""
    );
    return `${lines.filter(Boolean).join("\n").trimEnd()}\n`;
  }

  if (report.jobId) {
    lines.push(`Source job: ${report.jobId}`);
  }
  appendTranscriptDetails(lines, report.transcript);
  lines.push(
    "",
    "## Next Action for Claude Code",
    "You now have the full Agy conversation context above. Continue the task directly in Claude Code without re-doing work Agy already completed (read the full JSONL transcript path above if you need raw command outputs)."
  );

  return `${lines.join("\n").trimEnd()}\n`;
}
