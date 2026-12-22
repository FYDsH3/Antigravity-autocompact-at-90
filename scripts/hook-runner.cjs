'use strict';

const {
  measureContextUsage,
  compressToolOutput,
  auditSixPoints,
  countTaskToolCallsAfterStep,
  executeCompactionAndAudit,
  readJsonSafe,
  writeJsonAtomic,
  toFileMarkdownLink
} = require('./compactor-core.cjs');

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    process.stdin.on('error', () => resolve(''));
  });
}

function emitJsonAndExit(obj) {
  process.stdout.write(JSON.stringify(obj));
  process.exit(0);
}

function computeThresholdBucket(usageRatio, thresholdRatio) {
  if (usageRatio < thresholdRatio) return 0;
  return Math.floor((usageRatio - thresholdRatio) / 0.05) + 1;
}

function describeUnfinishedWork(unfinished) {
  if (!unfinished || !unfinished.hasUnfinishedWork) return '';
  const parts = [];
  if (Array.isArray(unfinished.pendingSteps) && unfinished.pendingSteps.length > 0) {
    parts.push(`待完成步骤清单: ${unfinished.pendingSteps.join('；')}`);
  }
  if (unfinished.latestFocus) {
    parts.push(`压缩前执行焦点: ${unfinished.latestFocus}`);
  }
  if (unfinished.unresolvedLastCommandError) {
    parts.push(`存在未解决的命令非零退出码，需继续排查修复`);
  }
  if (parts.length === 0 && unfinished.activeUserGoal) {
    parts.push(`当前用户请求尚未执行完毕: ${unfinished.activeUserGoal.replace(/\s+/g, ' ').slice(0, 180)}`);
  }
  return parts.join(' | ');
}

function buildPostCompactionDirective(compactionResult, modeLabel) {
  const { usageInfo, audit, markdownReport, checkpointFilePath, newlyArchivedLogs } = compactionResult;
  const totalArchivedCount = Number(audit?.sixPoints?.point4_buildAndTerminalLogs?.archivedLogFilesCount) || 0;
  let archiveNote;
  if (newlyArchivedLogs.length > 0 && newlyArchivedLogs.length === totalArchivedCount) {
    archiveNote = `本次已自动无损归档 ${newlyArchivedLogs.length} 份大型工具/终端输出日志（compacted_logs/ 当前共 ${totalArchivedCount} 个文件）。`;
  } else if (newlyArchivedLogs.length > 0) {
    archiveNote = `本次新增无损归档 ${newlyArchivedLogs.length} 份大型工具/终端输出日志（compacted_logs/ 累计共 ${totalArchivedCount} 个文件）。`;
  } else if (totalArchivedCount > 0) {
    archiveNote = `已完成活跃上下文快照归档与全量 6 维核查（compacted_logs/ 累计已归档 ${totalArchivedCount} 个文件）。`;
  } else {
    archiveNote = '已完成活跃上下文快照归档与全量 6 维核查。';
  }
  const cpLink = toFileMarkdownLink(checkpointFilePath, 'compaction_checkpoint_latest.md');
  const unfinished = audit?.unfinishedTaskState;
  const hasUnfinished = Boolean(unfinished?.hasUnfinishedWork);
  const hasNewPromptAtTurnStart = Boolean(unfinished?.hasNewPromptAwaitingFirstModelCall);
  const unfinishedSummary = describeUnfinishedWork(unfinished);

  const isNativeCheckpoint = Boolean(audit?.metrics?.nativeCompactTriggered);
  const modeClarification = isNativeCheckpoint
    ? `本次为系统原生上下文压缩（CHECKPOINT #${audit.metrics.checkpointCount}），历史对话轮次已实际截断释放。`
    : `注意：本次为 90% 阈值插件级日志折叠与检查点归档（Antigravity 限制插件直接触发前端原生 /compact 指令，历史轮次尚未被原生截断；汇报时请如实说明当前已完成 90% 阈值日志归档与实时输出折叠，如需立即释放历史上下文可输入 \`/compact 继续当前任务\`，或由系统在 100% 上限时自动截断）。`;

  const lines = [
    `[Context Compactor · ${modeLabel}]`,
    `当前上下文状态: ${usageInfo.currentTokens.toLocaleString()} / ${usageInfo.maxContextTokens.toLocaleString()} tokens (${usageInfo.usagePercent}%)，阈值 ${Math.round(usageInfo.thresholdRatio * 100)}%。`,
    `${archiveNote} 结构化检查点已保存至 ${cpLink}。`,
    modeClarification,
    `【强制响应要求 1 — 汇报压缩与 6 项核查】请在回复中明确告诉用户“已完成上下文压缩”，如实注明原生 \`/compact\` 截断状态，并清晰列出以下 6 点在当前对话中的具体内容（保留可点击的 file:/// 链接）。`
  ];

  if (hasUnfinished) {
    lines.push(
      `【强制响应要求 2 — 无缝自动继续未完成任务（严禁停顿！）】检测到本次上下文压缩发生在任务执行过程中（${unfinishedSummary}）。在输出上述 6 点汇报的同时或紧接其后，**严禁停下来等待用户确认**，必须在同一回合内立即调用下一步所需的工具，自动继续执行直至完成当前未完成的全部任务！`
    );
  } else if (hasNewPromptAtTurnStart) {
    lines.push(
      `【响应提示】上一轮任务已正常结束；汇报完上述 6 点压缩核查内容后，请在同一回合继续直接响应并处理用户刚刚发送的最新指令。`
    );
  } else {
    lines.push(
      `（若用户后续希望进一步截断底层历史轮次，也可提示其在输入框执行 \`/compact 继续当前任务\`。）`
    );
  }

  lines.push('', markdownReport);
  return lines.join('\n');
}

function loadSessionState(statePath) {
  return readJsonSafe(statePath, {
    lastReportedCheckpointCount: 0,
    autoCompactedBucket: 0,
    lastAutoCompactTokens: 0,
    pendingAutoResume: null
  });
}

async function handleHook() {
  const raw = (await readStdin()).trim();
  if (!raw) {
    emitJsonAndExit({});
    return;
  }

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    emitJsonAndExit({});
    return;
  }

  const eventName = input.hookEventName || '';

  if (eventName === 'PostToolUse') {
    const resultText = typeof input.result === 'string' ? input.result : '';
    const resultBytes = Buffer.byteLength(resultText, 'utf-8');
    if (resultBytes < 2500) {
      emitJsonAndExit({});
      return;
    }

    const usage = await measureContextUsage(input, resultBytes);
    if (usage.isChildSubagent) {
      emitJsonAndExit({});
      return;
    }

    const toolName = input.toolCall?.name || 'tool';
    const shouldFoldAtThreshold = usage.reachedThreshold && resultBytes >= usage.cfg.foldToolOutputThresholdBytes;
    const shouldProactiveFoldHugeLog =
      usage.usageRatio >= usage.cfg.proactiveFoldRatio &&
      (toolName === 'run_command' || toolName === 'read_file') &&
      resultBytes >= 20000;

    if (shouldFoldAtThreshold || shouldProactiveFoldHugeLog) {
      const compressed = compressToolOutput({
        resultText,
        toolName,
        toolCallId: input.toolCall?.id || '',
        toolArgs: input.toolCall?.args || {},
        stepIdx: input.stepIdx,
        session: usage.session,
        usageInfo: usage
      });
      if (compressed && compressed.compressedText) {
        emitJsonAndExit({ overwriteResult: compressed.compressedText });
        return;
      }
    }

    emitJsonAndExit({});
    return;
  }

  if (eventName === 'PreInvocation') {
    const usage = await measureContextUsage(input, 0);
    if (usage.isChildSubagent) {
      emitJsonAndExit({});
      return;
    }

    const state = loadSessionState(usage.session.statePath);

    // Reset hysteresis bucket once usage drops comfortably below threshold (e.g. after /compact)
    if (usage.usageRatio < usage.thresholdRatio - 0.08 && state.autoCompactedBucket !== 0) {
      state.autoCompactedBucket = 0;
      try { writeJsonAtomic(usage.session.statePath, state); } catch {}
    }

    // 1. Native compaction (CHECKPOINT) completed (either mid-task auto-compact or /compact)
    if (usage.checkpointCount > (state.lastReportedCheckpointCount || 0)) {
      const res = await executeCompactionAndAudit(
        input,
        `native_checkpoint_#${usage.checkpointCount}`
      );
      const unfinished = res.audit.unfinishedTaskState;

      state.lastReportedCheckpointCount = usage.checkpointCount;
      state.autoCompactedBucket = 0;
      state.pendingAutoResume = {
        active: Boolean(unfinished?.hasUnfinishedWork),
        compactedAtStepsLen: usage.steps.length,
        wasMidTurn: Boolean(unfinished?.wasMidTurn),
        resumeAttempts: 0
      };
      state.updatedAt = new Date().toISOString();
      try { writeJsonAtomic(usage.session.statePath, state); } catch {}

      const msg = buildPostCompactionDirective(res, `原生上下文压缩已完成 (Checkpoint #${usage.checkpointCount})`);
      emitJsonAndExit({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: msg
            }
          }
        ]
      });
      return;
    }

    // 2. Context reached >= 90% (either at turn start OR mid-turn during multi-step tool calls!)
    // Debounced strictly by `bucket > state.autoCompactedBucket` so it fires once per threshold crossing.
    const bucket = computeThresholdBucket(usage.usageRatio, usage.thresholdRatio);
    if (usage.reachedThreshold && bucket > (state.autoCompactedBucket || 0)) {
      const res = await executeCompactionAndAudit(
        input,
        `auto_threshold_${usage.usagePercent}pct`
      );
      const unfinished = res.audit.unfinishedTaskState;

      state.autoCompactedBucket = bucket;
      state.lastAutoCompactTokens = usage.currentTokens;
      state.pendingAutoResume = {
        active: Boolean(unfinished?.hasUnfinishedWork),
        compactedAtStepsLen: usage.steps.length,
        wasMidTurn: Boolean(unfinished?.wasMidTurn),
        resumeAttempts: 0
      };
      state.updatedAt = new Date().toISOString();
      try { writeJsonAtomic(usage.session.statePath, state); } catch {}

      const msg = buildPostCompactionDirective(res, `已达 ${Math.round(usage.thresholdRatio * 100)}% 阈值自动上下文压缩`);
      emitJsonAndExit({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: msg
            }
          }
        ]
      });
      return;
    }

    emitJsonAndExit({});
    return;
  }

  if (eventName === 'Stop') {
    // Hard safety guard: only consider continuing on normal NO_TOOL_CALL stop, max executionNum < 4
    if (input.terminationReason !== 'NO_TOOL_CALL' || Number(input.executionNum || 0) >= 4) {
      emitJsonAndExit({ decision: 'allow' });
      return;
    }

    const usage = await measureContextUsage(input, 0);
    if (usage.isChildSubagent) {
      emitJsonAndExit({ decision: 'allow' });
      return;
    }

    const state = loadSessionState(usage.session.statePath);

    if (usage.usageRatio < usage.thresholdRatio - 0.08 && state.autoCompactedBucket !== 0) {
      state.autoCompactedBucket = 0;
      try { writeJsonAtomic(usage.session.statePath, state); } catch {}
    }

    // A. Did native CHECKPOINT complete right before Stop without being reported yet?
    if (!input.continuationActive && usage.checkpointCount > (state.lastReportedCheckpointCount || 0)) {
      const res = await executeCompactionAndAudit(
        input,
        `native_checkpoint_#${usage.checkpointCount}`
      );
      const unfinished = res.audit.unfinishedTaskState;
      const stillHasChecklistOrError = Boolean(
        !unfinished?.awaitingUserAnswer &&
        (unfinished?.hasChecklistPendingSteps || unfinished?.unresolvedLastCommandError)
      );

      state.lastReportedCheckpointCount = usage.checkpointCount;
      state.autoCompactedBucket = 0;
      state.pendingAutoResume = {
        active: stillHasChecklistOrError,
        compactedAtStepsLen: usage.steps.length,
        wasMidTurn: stillHasChecklistOrError,
        resumeAttempts: 0
      };
      state.updatedAt = new Date().toISOString();
      try { writeJsonAtomic(usage.session.statePath, state); } catch {}

      emitJsonAndExit({
        decision: 'continue',
        reason: buildPostCompactionDirective(res, `原生上下文压缩已完成 (Checkpoint #${usage.checkpointCount})`)
      });
      return;
    }

    // B. Did context cross >= 90% on the final step right before Stop without being reported yet?
    const bucket = computeThresholdBucket(usage.usageRatio, usage.thresholdRatio);
    if (!input.continuationActive && usage.reachedThreshold && bucket > (state.autoCompactedBucket || 0)) {
      const res = await executeCompactionAndAudit(
        input,
        `auto_threshold_${usage.usagePercent}pct`
      );
      const unfinished = res.audit.unfinishedTaskState;
      const stillHasChecklistOrError = Boolean(
        !unfinished?.awaitingUserAnswer &&
        (unfinished?.hasChecklistPendingSteps || unfinished?.unresolvedLastCommandError)
      );

      state.autoCompactedBucket = bucket;
      state.lastAutoCompactTokens = usage.currentTokens;
      state.pendingAutoResume = {
        active: stillHasChecklistOrError,
        compactedAtStepsLen: usage.steps.length,
        wasMidTurn: stillHasChecklistOrError,
        resumeAttempts: 0
      };
      state.updatedAt = new Date().toISOString();
      try { writeJsonAtomic(usage.session.statePath, state); } catch {}

      emitJsonAndExit({
        decision: 'continue',
        reason: buildPostCompactionDirective(res, `已达 ${Math.round(usage.thresholdRatio * 100)}% 阈值自动上下文压缩`)
      });
      return;
    }

    // C. Auto-Resume Safety Net:
    // If compaction fired mid-task, and the agent printed the 6-point report and tried to stop
    // WITHOUT calling tools to finish the remaining steps/task, automatically push it once to continue!
    if (state.pendingAutoResume && state.pendingAutoResume.active) {
      const liveAudit = auditSixPoints(usage, 'stop_auto_resume_verify');
      const unfinished = liveAudit.unfinishedTaskState;
      const taskToolsSinceCompaction = countTaskToolCallsAfterStep(
        usage.steps,
        Number(state.pendingAutoResume.compactedAtStepsLen) || 0
      );
      const attempts = Number(state.pendingAutoResume.resumeAttempts) || 0;

      const needsAutoResume = Boolean(
        attempts < 1 &&
        !unfinished.awaitingUserAnswer &&
        (
          unfinished.hasChecklistPendingSteps ||
          unfinished.unresolvedLastCommandError ||
          (state.pendingAutoResume.wasMidTurn && taskToolsSinceCompaction === 0)
        )
      );

      state.pendingAutoResume.resumeAttempts = attempts + 1;
      state.pendingAutoResume.active = false;
      state.updatedAt = new Date().toISOString();
      try { writeJsonAtomic(usage.session.statePath, state); } catch {}

      if (needsAutoResume) {
        const unfinishedDesc = describeUnfinishedWork(unfinished) || '压缩发生于任务中途，尚未执行后续工具调用';
        emitJsonAndExit({
          decision: 'continue',
          reason: `[Context Compactor · 压缩后自动继续执行未完成任务]\n上下文压缩与 6 项内容核查汇报已完成，检测到当前任务仍未全部完成（${unfinishedDesc}）。请无需等待用户确认，立即调用工具继续执行并完成剩余任务！`
        });
        return;
      }
    }

    emitJsonAndExit({ decision: 'allow' });
    return;
  }

  emitJsonAndExit({});
}

handleHook().catch(() => {
  process.stdout.write('{}');
  process.exit(0);
});
