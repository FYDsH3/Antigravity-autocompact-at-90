'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { fileURLToPath } = require('node:url');
const { execFileSync } = require('node:child_process');

const DEFAULT_THRESHOLD_RATIO = 0.90;
const DEFAULT_MAX_CONTEXT_TOKENS = 512000;
const APP_DIR_CANDIDATES = ['antigravity', 'antigravity-cli', 'antigravity-ide'];
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i;
const TRUNCATED_BYTES_RE = /<truncated\s+(\d+)\s+bytes>/gi;
const SUBAGENT_SENDER_RE = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;
const MD_LINK_PATH_RE = /!?\[[^\]]*\]\((file:\/\/\/?[^)\r\n]+|[A-Za-z]:(?:\\|\/(?!\/))[^)\r\n]+|\/(?:Users|home|workspace|tmp|var|opt|etc|mnt|Volumes)\/[^)\r\n]+)\)/gi;
const FILE_URI_TOKEN_RE = /\bfile:\/\/\/?[^\s"'`<>|*?)}\]]+/gi;
const WIN_PATH_TOKEN_RE = /(?<![A-Za-z0-9_/@])[A-Za-z]:(?:\\|\/(?!\/))[^\s"'`<>|*?:)\]]+/g;
const POSIX_PATH_TOKEN_RE = /(?<![A-Za-z0-9_:/])\/(?:Users|home|workspace|tmp|var|opt|etc|mnt|Volumes)\/[^\s"'`<>|*?:)\]]+/g;

function isFile(p) {
  try {
    return Boolean(p && fs.statSync(p, { throwIfNoEntry: false })?.isFile());
  } catch {
    return false;
  }
}

function isDirectory(p) {
  try {
    return Boolean(p && fs.statSync(p, { throwIfNoEntry: false })?.isDirectory());
  } catch {
    return false;
  }
}

function toPosixPath(p) {
  if (!p || typeof p !== 'string') return '';
  return p.replace(/\\\\/g, '/').replace(/\\/g, '/');
}

function toFileMarkdownLink(absPath, customLabel) {
  const posix = toPosixPath(absPath);
  if (!posix) return customLabel || '';
  const uri = posix.startsWith('/') ? `file://${posix}` : `file:///${posix}`;
  const label = customLabel || path.basename(posix) || posix;
  return `[${label}](${uri})`;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf-8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!isFile(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return fallback;
  }
}

function resolveAppDataDir() {
  const envDir = (process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (envDir && isDirectory(envDir)) return envDir;
  const geminiRoot = path.join(os.homedir(), '.gemini');
  for (const name of APP_DIR_CANDIDATES) {
    const candidate = path.join(geminiRoot, name);
    if (isDirectory(path.join(candidate, 'brain'))) return candidate;
  }
  return path.join(geminiRoot, 'antigravity');
}

function loadPluginConfig() {
  const pluginData = (process.env.PLUGIN_DATA || '').trim();
  const pluginRoot = (process.env.PLUGIN_ROOT || path.resolve(__dirname, '..')).trim();
  const dataCfg = pluginData ? readJsonSafe(path.join(pluginData, 'config.json'), {}) : {};
  const rootCfg = readJsonSafe(path.join(pluginRoot, 'compactor.config.json'), {});
  const merged = { ...rootCfg, ...dataCfg };

  let thresholdRatio = Number(process.env.AGY_COMPACT_THRESHOLD ?? merged.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO);
  if (!Number.isFinite(thresholdRatio) || thresholdRatio < 0.05 || thresholdRatio > 1.0) {
    thresholdRatio = DEFAULT_THRESHOLD_RATIO;
  }
  let fallbackMaxTokens = Number(process.env.AGY_COMPACT_MAX_TOKENS ?? merged.fallbackMaxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS);
  if (!Number.isFinite(fallbackMaxTokens) || fallbackMaxTokens < 10000) {
    fallbackMaxTokens = DEFAULT_MAX_CONTEXT_TOKENS;
  }
  const foldToolOutputThresholdBytes = Number(merged.foldToolOutputThresholdBytes) > 1024
    ? Number(merged.foldToolOutputThresholdBytes)
    : 6000;
  const proactiveFoldRatio = Number(merged.proactiveFoldRatio) > 0.3
    ? Number(merged.proactiveFoldRatio)
    : 0.80;

  return {
    thresholdRatio,
    fallbackMaxTokens,
    foldToolOutputThresholdBytes,
    proactiveFoldRatio
  };
}

function estimateRawBytes(str) {
  if (!str || typeof str !== 'string') return 0;
  let bytes = Buffer.byteLength(str, 'utf-8');
  if (str.includes('<truncated ')) {
    TRUNCATED_BYTES_RE.lastIndex = 0;
    let m;
    while ((m = TRUNCATED_BYTES_RE.exec(str)) !== null) {
      const extra = parseInt(m[1], 10);
      if (Number.isFinite(extra) && extra > 0) bytes += extra;
    }
  }
  return bytes;
}

function cleanArgString(val) {
  if (val === null || val === undefined) return '';
  if (typeof val !== 'string') return String(val);
  let s = val.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return s.replace(/^"+|"+$/g, '').replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

function cleanUserPrompt(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  let text = m ? m[1] : raw;
  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gi, '');
  return text.replace(/\r\n/g, '\n').trim();
}

function resolveSessionPaths(input = {}) {
  const appDataDir = resolveAppDataDir();
  let conversationId = (
    input.conversationId ||
    process.env.ANTIGRAVITY_CONVERSATION_ID ||
    ''
  ).trim();

  if (!conversationId) {
    // Fallback: pick most recently updated top-level conversation in brain/
    const brainDir = path.join(appDataDir, 'brain');
    if (isDirectory(brainDir)) {
      let bestId = '';
      let bestMtime = 0;
      for (const dirent of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (!dirent.isDirectory()) continue;
        const tp = path.join(brainDir, dirent.name, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const st = fs.statSync(tp, { throwIfNoEntry: false });
          if (st && st.mtimeMs > bestMtime) {
            const head = fs.readFileSync(tp, 'utf-8').slice(0, 800);
            if (!SUBAGENT_SENDER_RE.test(head)) {
              bestMtime = st.mtimeMs;
              bestId = dirent.name;
            }
          }
        } catch {}
      }
      conversationId = bestId;
    }
  }

  const artifactDirectoryPath = input.artifactDirectoryPath && isDirectory(input.artifactDirectoryPath)
    ? input.artifactDirectoryPath
    : (conversationId ? path.join(appDataDir, 'brain', conversationId) : '');

  const transcriptPath = input.transcriptPath && isFile(input.transcriptPath)
    ? input.transcriptPath
    : (artifactDirectoryPath
      ? path.join(artifactDirectoryPath, '.system_generated', 'logs', 'transcript.jsonl')
      : '');

  const transcriptFullPath = transcriptPath
    ? path.join(path.dirname(transcriptPath), 'transcript_full.jsonl')
    : '';

  const scratchDir = artifactDirectoryPath
    ? path.join(artifactDirectoryPath, 'scratch')
    : path.join(os.tmpdir(), 'agy-context-compactor', conversationId || 'default');

  const workspacePaths = Array.isArray(input.workspacePaths) && input.workspacePaths.length > 0
    ? input.workspacePaths
    : (input.cwd ? [input.cwd] : []);

  return {
    appDataDir,
    conversationId,
    artifactDirectoryPath,
    transcriptPath,
    transcriptFullPath,
    scratchDir,
    statePath: path.join(scratchDir, '.context_compactor_state.json'),
    lsCachePath: path.join(scratchDir, '.context_compactor_ls_cache.json'),
    compactedLogsDir: path.join(scratchDir, 'compacted_logs'),
    latestCheckpointMdPath: path.join(scratchDir, 'compaction_checkpoint_latest.md'),
    latestAuditJsonPath: path.join(scratchDir, 'compaction_audit_latest.json'),
    workspacePaths,
    cwd: input.cwd || workspacePaths[0] || process.cwd(),
    modelName: input.modelName || '',
    lastUserInput: input.lastUserInput || '',
    rootConversationId: input.rootConversationId || conversationId
  };
}

function parseTranscriptSteps(transcriptPath) {
  if (!transcriptPath || !isFile(transcriptPath)) {
    return { steps: [], isSubagent: false };
  }
  const raw = fs.readFileSync(transcriptPath, 'utf-8');
  const lines = raw.split('\n');
  const byIdx = new Map();
  const unindexed = [];
  let isSubagent = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.length < 2) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;

    if (i === 0 && typeof obj.content === 'string' && SUBAGENT_SENDER_RE.test(obj.content)) {
      isSubagent = true;
    }

    if (typeof obj.step_index === 'number') {
      const prev = byIdx.get(obj.step_index);
      if (prev) {
        byIdx.set(obj.step_index, {
          ...prev,
          ...obj,
          content: (typeof obj.content === 'string' && obj.content.length > 0) ? obj.content : (prev.content || ''),
          tool_calls: (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) ? obj.tool_calls : (prev.tool_calls || []),
          input_tokens: (typeof obj.input_tokens === 'number' && obj.input_tokens > 0) ? obj.input_tokens : (prev.input_tokens || 0),
          cache_read_tokens: (typeof obj.cache_read_tokens === 'number' && obj.cache_read_tokens > 0) ? obj.cache_read_tokens : (prev.cache_read_tokens || 0),
          output_tokens: (typeof obj.output_tokens === 'number' && obj.output_tokens > 0) ? obj.output_tokens : (prev.output_tokens || 0),
          truncated_fields: Array.isArray(obj.truncated_fields) ? obj.truncated_fields : prev.truncated_fields
        });
      } else {
        byIdx.set(obj.step_index, obj);
      }
    } else {
      unindexed.push(obj);
    }
  }

  const steps = [
    ...[...byIdx.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]),
    ...unindexed
  ];
  return { steps, isSubagent };
}

function readFullStepByIndex(transcriptFullPath, targetStepIndex) {
  if (!transcriptFullPath || !isFile(transcriptFullPath) || typeof targetStepIndex !== 'number') {
    return null;
  }
  try {
    const needle = `"step_index":${targetStepIndex}`;
    const needleSpaced = `"step_index": ${targetStepIndex}`;
    const lines = fs.readFileSync(transcriptFullPath, 'utf-8').split('\n');
    let matched = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      if (!line.includes(needle) && !line.includes(needleSpaced)) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && obj.step_index === targetStepIndex) {
          matched = obj;
          if (typeof obj.content === 'string' && obj.content.length > 0) break;
        }
      } catch {}
    }
    return matched;
  } catch {
    return null;
  }
}

function fetchLanguageServerContextMeta(conversationId, timeoutMs = 1200) {
  const rawAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!rawAddr || !csrf || !conversationId) {
    return Promise.resolve(null);
  }
  const baseUrl = /^https?:\/\//i.test(rawAddr) ? rawAddr : `http://${rawAddr}`;
  let urlObj;
  try {
    urlObj = new URL('/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata', baseUrl);
  } catch {
    return Promise.resolve(null);
  }
  const payloadBuf = Buffer.from(JSON.stringify({
    cascadeId: conversationId,
    generatorMetadataOffset: 0,
    includeMessages: false
  }), 'utf-8');

  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: urlObj.hostname === 'localhost' ? '127.0.0.1' : urlObj.hostname,
        port: urlObj.port,
        path: urlObj.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrf,
          'Content-Length': payloadBuf.length
        },
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            const list = Array.isArray(parsed?.generatorMetadata)
              ? parsed.generatorMetadata
              : (Array.isArray(parsed?.data?.generatorMetadata) ? parsed.data.generatorMetadata : []);
            let maxContextTokens = 0;
            let estimatedTokensUsed = 0;
            let modelLabel = '';
            let groups = [];
            for (let i = list.length - 1; i >= 0; i--) {
              const cm = list[i]?.chatModel;
              if (!cm) continue;
              if (!modelLabel && cm.modelDisplayName) modelLabel = cm.modelDisplayName;
              const cwm = cm.chatStartMetadata?.contextWindowMetadata;
              if (cwm) {
                if (!maxContextTokens && Number(cwm.maxContextTokens) > 0) {
                  maxContextTokens = Number(cwm.maxContextTokens);
                }
                const tbTotal = Number(cwm.tokenBreakdown?.totalTokens) || 0;
                const estUsed = Number(cwm.estimatedTokensUsed) || 0;
                if (!estimatedTokensUsed && (tbTotal > 0 || estUsed > 0)) {
                  estimatedTokensUsed = Math.max(tbTotal, estUsed);
                }
                if (groups.length === 0 && Array.isArray(cwm.tokenBreakdown?.groups)) {
                  groups = cwm.tokenBreakdown.groups.map((g) => ({
                    name: g.name || '',
                    numTokens: Number(g.numTokens) || 0
                  }));
                }
              }
              if (maxContextTokens > 0 && estimatedTokensUsed > 0) break;
            }
            if (maxContextTokens > 0 || estimatedTokensUsed > 0) {
              resolve({
                maxContextTokens,
                estimatedTokensUsed,
                modelLabel,
                groups,
                generatorCount: list.length,
                fetchedAtMs: Date.now()
              });
              return;
            }
            resolve(null);
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      resolve(null);
    });
    req.write(payloadBuf);
    req.end();
  });
}

async function measureContextUsage(sessionInput = {}, extraPendingBytes = 0) {
  const cfg = loadPluginConfig();
  const session = resolveSessionPaths(sessionInput);
  const { steps, isSubagent } = parseTranscriptSteps(session.transcriptPath);

  const isChildSubagent = Boolean(
    isSubagent ||
    (session.rootConversationId &&
      session.conversationId &&
      session.rootConversationId.toLowerCase() !== session.conversationId.toLowerCase())
  );

  let lastCheckpointPos = -1;
  let checkpointCount = 0;
  let lastPlannerPos = -1;
  let lastActivePlannerTokens = 0;
  let firstBaseOverheadTokens = 16000;
  const observedCompactTriggers = [];
  let runningPlannerTokens = 0;

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (st.type === 'PLANNER_RESPONSE') {
      const tok = (Number(st.input_tokens) || 0) + (Number(st.cache_read_tokens) || 0);
      if (tok > 0) {
        if (runningPlannerTokens === 0) {
          firstBaseOverheadTokens = Math.min(35000, Math.max(8000, tok));
        }
        runningPlannerTokens = tok;
      }
      lastPlannerPos = i;
    } else if (st.type === 'CHECKPOINT') {
      checkpointCount += 1;
      lastCheckpointPos = i;
      if (runningPlannerTokens > 0) {
        observedCompactTriggers.push(runningPlannerTokens);
      }
    }
  }

  // Sum active bytes added after the latest PLANNER_RESPONSE (or after CHECKPOINT)
  const anchorPos = Math.max(lastCheckpointPos, lastPlannerPos);
  let trailingBytesAfterAnchor = Math.max(0, Number(extraPendingBytes) || 0);
  for (let i = anchorPos + 1; i < steps.length; i++) {
    const st = steps[i];
    trailingBytesAfterAnchor += estimateRawBytes(st.content || '');
    if (Array.isArray(st.tool_calls)) {
      trailingBytesAfterAnchor += estimateRawBytes(JSON.stringify(st.tool_calls));
    }
  }
  const trailingEstTokens = Math.round(trailingBytesAfterAnchor / 4);

  for (let i = steps.length - 1; i > lastCheckpointPos; i--) {
    if (steps[i].type === 'PLANNER_RESPONSE') {
      const tok = (Number(steps[i].input_tokens) || 0) + (Number(steps[i].cache_read_tokens) || 0);
      if (tok > 0) {
        lastActivePlannerTokens = tok;
        break;
      }
    }
  }

  let lsMeta = await fetchLanguageServerContextMeta(session.conversationId);
  if (lsMeta && session.lsCachePath) {
    try { writeJsonAtomic(session.lsCachePath, lsMeta); } catch {}
  } else if (!lsMeta && session.lsCachePath) {
    lsMeta = readJsonSafe(session.lsCachePath, null);
  }

  const observedMedianCeiling = observedCompactTriggers.length > 0
    ? observedCompactTriggers.slice().sort((a, b) => a - b)[Math.floor(observedCompactTriggers.length / 2)]
    : 0;

  const maxContextTokens =
    (lsMeta && lsMeta.maxContextTokens > 0 ? lsMeta.maxContextTokens : 0) ||
    observedMedianCeiling ||
    cfg.fallbackMaxTokens;

  const checkpointIsNewerThanLastPlanner = lastCheckpointPos >= 0 && lastCheckpointPos > lastPlannerPos;

  let currentTokens = 0;
  let tokenSource = 'transcript';

  if (checkpointIsNewerThanLastPlanner) {
    const cpBytes = estimateRawBytes(steps[lastCheckpointPos]?.content || '');
    currentTokens = firstBaseOverheadTokens + Math.round(cpBytes / 4) + trailingEstTokens;
    tokenSource = 'post_checkpoint_estimate';
  } else if (lsMeta && lsMeta.estimatedTokensUsed > 0 && lastActivePlannerTokens > 0) {
    // lsMeta reflects the start of the latest model invocation; add trailing tool results since then
    currentTokens = Math.max(lsMeta.estimatedTokensUsed, lastActivePlannerTokens) + trailingEstTokens;
    tokenSource = 'language_server';
  } else if (lsMeta && lsMeta.estimatedTokensUsed > 0) {
    currentTokens = lsMeta.estimatedTokensUsed + trailingEstTokens;
    tokenSource = 'language_server';
  } else if (lastActivePlannerTokens > 0) {
    currentTokens = lastActivePlannerTokens + trailingEstTokens;
    tokenSource = 'transcript_tokens';
  } else {
    let totalActiveBytes = trailingBytesAfterAnchor;
    for (let i = Math.max(0, lastCheckpointPos + 1); i <= anchorPos && i < steps.length; i++) {
      totalActiveBytes += estimateRawBytes(steps[i]?.content || '');
    }
    currentTokens = firstBaseOverheadTokens + Math.round(totalActiveBytes / 4);
    tokenSource = 'byte_estimate';
  }

  const usageRatio = maxContextTokens > 0 ? currentTokens / maxContextTokens : 0;
  const usagePercent = Math.round(usageRatio * 1000) / 10;
  const thresholdTokens = Math.round(maxContextTokens * cfg.thresholdRatio);

  return {
    cfg,
    session,
    steps,
    isChildSubagent,
    checkpointCount,
    lastCheckpointPos,
    lastPlannerPos,
    checkpointIsNewerThanLastPlanner,
    currentTokens,
    maxContextTokens,
    thresholdRatio: cfg.thresholdRatio,
    thresholdTokens,
    usageRatio,
    usagePercent,
    reachedThreshold: usageRatio >= cfg.thresholdRatio,
    tokenSource,
    modelLabel: (lsMeta && lsMeta.modelLabel) || session.modelName || 'Active Model',
    breakdownGroups: (lsMeta && lsMeta.groups) || []
  };
}

function compressToolOutput({ resultText, toolName, toolCallId, toolArgs, stepIdx, session, usageInfo }) {
  const rawBytes = Buffer.byteLength(resultText || '', 'utf-8');
  if (!resultText || rawBytes < 2048) {
    return null;
  }

  fs.mkdirSync(session.compactedLogsDir, { recursive: true });
  const safeTool = String(toolName || 'tool').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeCallId = String(toolCallId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(-12);
  const idPart = safeCallId ? `_${safeCallId}` : '';
  const fileName = `step_${typeof stepIdx === 'number' ? stepIdx : Date.now()}${idPart}_${safeTool}.log`;
  const archivePath = path.join(session.compactedLogsDir, fileName);
  fs.writeFileSync(archivePath, resultText, 'utf-8');

  const lines = resultText.replace(/\r\n/g, '\n').split('\n');
  const statusLine = lines.find((l) => /^Command exited with code/i.test(l.trim())) || '';
  const signalRe = /\b(error|failed|failure|exception|traceback|panic|fatal|warn|warning|err!|denied)\b/i;
  const signalLines = [];
  for (let i = 0; i < lines.length && signalLines.length < 16; i++) {
    const trimmed = lines[i].trim();
    if (trimmed && signalRe.test(trimmed)) {
      signalLines.push(`L${i + 1}: ${trimmed.slice(0, 220)}`);
    }
  }

  const headLines = lines.slice(0, 10).map((l) => l.slice(0, 220));
  const tailLines = lines.length > 22
    ? lines.slice(-14).map((l) => l.slice(0, 220))
    : [];

  const targetHint = cleanArgString(
    toolArgs?.CommandLine || toolArgs?.Path || toolArgs?.ToolName || ''
  ).replace(/\s+/g, ' ').trim().slice(0, 120);

  const pctText = usageInfo ? `${usageInfo.usagePercent}%` : '>=90%';
  const sections = [
    `[Context Compactor · 90% 阈值自动日志折叠] 原始输出 ${rawBytes} bytes (~${Math.round(rawBytes / 4)} tokens)，当前上下文占用 ${pctText}。`,
    `完整原始输出已无损归档至: ${archivePath}`,
    targetHint ? `目标调用: ${toolName} (${targetHint})` : `目标调用: ${toolName}`,
    statusLine ? `执行状态: ${statusLine}` : null,
    `总行数: ${lines.length}`,
    signalLines.length > 0 ? `\n--- 关键错误/告警摘要 (${signalLines.length} 条) ---\n${signalLines.join('\n')}` : '\n--- 关键错误/告警摘要: 未检测到明显报错关键字 ---',
    `\n--- 输出开头 (前 ${headLines.length} 行) ---\n${headLines.join('\n')}`,
    tailLines.length > 0 ? `\n--- 输出末尾 (后 ${tailLines.length} 行) ---\n${tailLines.join('\n')}` : null,
    `\n[提示] 如需查看完整细节，可使用 read_file 按需分段读取 ${archivePath}。`
  ].filter(Boolean);

  const compressedText = sections.join('\n');
  const compressedBytes = Buffer.byteLength(compressedText, 'utf-8');
  if (compressedBytes >= rawBytes * 0.85) {
    return null;
  }

  return {
    compressedText,
    archivePath,
    originalBytes: rawBytes,
    compressedBytes,
    savedBytes: rawBytes - compressedBytes,
    savedEstTokens: Math.round((rawBytes - compressedBytes) / 4)
  };
}

function extractConstraintsFromPrompts(userPrompts, workspacePaths) {
  const constraints = [];
  const seen = new Set();
  const addConstraint = (c) => {
    const norm = c.replace(/\s+/g, ' ').trim();
    if (!norm || norm.length < 4) return;
    const lower = norm.toLowerCase();
    if (seen.has(lower)) return;
    for (const existing of constraints) {
      if (existing.toLowerCase().includes(lower)) return;
    }
    seen.add(lower);
    constraints.push(norm.slice(0, 260));
  };

  const constraintSentenceRe = /(?:要求|约束|必须|务必|禁止|不要|不能|切勿|限制|仅限|确保|完成.*?后|达到\s*\d+%|must\b|never\b|do not\b|don't\b|required|constraint)[^。\n;；]*/gi;

  for (const p of userPrompts) {
    const text = p.text || '';
    let m;
    constraintSentenceRe.lastIndex = 0;
    while ((m = constraintSentenceRe.exec(text)) !== null) {
      addConstraint(m[0]);
      if (constraints.length >= 12) break;
    }
    // Also capture numbered requirement items
    const numbered = text.match(/(?:^|\s)\d+[.、)）]\s*[^0-9\n][^\n。；;]{2,80}/g) || [];
    for (const item of numbered.slice(0, 8)) {
      addConstraint(item);
    }
  }

  const ruleFiles = [];
  for (const ws of workspacePaths || []) {
    if (!ws || !isDirectory(ws)) continue;
    for (const rel of ['AGENTS.md', 'GEMINI.md', '.agents/rules/AGENTS.md']) {
      const rp = path.join(ws, rel);
      if (isFile(rp)) ruleFiles.push(rp);
    }
  }

  return { constraints: constraints.slice(0, 10), workspaceRuleFiles: ruleFiles };
}

function normalizeLocalFilePath(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return '';
  let s = cleanArgString(rawInput).trim();
  if (!s || /[\r\n]/.test(s)) return '';

  // Strip surrounding angle brackets or quotes
  s = s.replace(/^[<"'`]+|[>"'`]+$/g, '').trim();

  // Strip markdown link line anchors or query strings (e.g. #L86-L94, ?v=123)
  s = s.replace(/#L?\d+(?:-L?\d+)?$/i, '').replace(/\?[^\s/\\]+$/, '');

  // Strip trailing punctuation while preserving balanced parentheses in filenames like "img (1).png"
  s = s.replace(/[.,;:!`'"]+$/g, '');
  while (s.endsWith(')')) {
    const openCount = (s.match(/\(/g) || []).length;
    const closeCount = (s.match(/\)/g) || []).length;
    if (closeCount > openCount) {
      s = s.slice(0, -1);
    } else {
      break;
    }
  }

  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s);
    } catch {
      let stripped = s.replace(/^file:\/\/\/?/i, '');
      try { stripped = decodeURIComponent(stripped); } catch {}
      if (!/^[A-Za-z]:/.test(stripped) && !stripped.startsWith('/')) {
        stripped = '/' + stripped;
      }
      s = stripped;
    }
  } else if (/^[A-Za-z]:[\\/]/.test(s) && s.includes('%')) {
    try {
      const decoded = decodeURIComponent(s);
      if (isFile(decoded)) s = decoded;
    } catch {}
  }

  // Reject non-file URLs or bogus drive prefixes like e:///C:/...
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) || /^[A-Za-z]:\/\//.test(s)) {
    return '';
  }

  // Unescape doubled backslashes if coming from raw serialized JSON text
  if (!isFile(s) && s.includes('\\\\')) {
    const unescaped = s.replace(/\\\\/g, '\\');
    if (isFile(unescaped)) s = unescaped;
  }

  return s.trim();
}

function isLikelyStandaloneLocalPath(s) {
  if (!s || typeof s !== 'string' || /[\r\n]/.test(s)) return false;
  if (/^file:\/\/\/?/i.test(s)) return true;
  if (/^[A-Za-z]:(?:\\|\/(?!\/))[^:*?"<>|\r\n]+$/.test(s)) return true;
  if (/^\/(?:Users|home|workspace|tmp|var|opt|etc|mnt|Volumes)\/[^:*?"<>|\r\n]+$/.test(s)) return true;
  return false;
}

function extractFilePathsFromText(text) {
  if (!text || typeof text !== 'string') return [];
  const candidates = [];

  // 1. Markdown links/images (supports spaces inside parentheses)
  MD_LINK_PATH_RE.lastIndex = 0;
  let m;
  while ((m = MD_LINK_PATH_RE.exec(text)) !== null) {
    if (m[1]) candidates.push(m[1]);
  }

  // 2. Bare file:// URIs — blank them out after extraction so "file:///C:/..." is never re-matched as "e:///C:/..."
  FILE_URI_TOKEN_RE.lastIndex = 0;
  const textWithoutFileUris = text.replace(FILE_URI_TOKEN_RE, (uri) => {
    candidates.push(uri);
    return ' '.repeat(uri.length);
  });

  // 3. Bare Windows & POSIX paths
  WIN_PATH_TOKEN_RE.lastIndex = 0;
  while ((m = WIN_PATH_TOKEN_RE.exec(textWithoutFileUris)) !== null) {
    candidates.push(m[0]);
  }
  POSIX_PATH_TOKEN_RE.lastIndex = 0;
  while ((m = POSIX_PATH_TOKEN_RE.exec(textWithoutFileUris)) !== null) {
    candidates.push(m[0]);
  }

  return candidates;
}

function collectImagesFromSession(steps, lastCheckpointPos, session) {
  const earlyImages = new Map();
  const recentImages = new Map();

  const recordImg = (rawPath, sourceDesc, stepPos) => {
    const cleaned = normalizeLocalFilePath(rawPath);
    if (!cleaned || !IMAGE_EXT_RE.test(cleaned)) return;
    if (!isLikelyStandaloneLocalPath(cleaned)) return;
    const norm = toPosixPath(cleaned);
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    const exists = isFile(cleaned);
    let sizeBytes = 0;
    try {
      if (exists) sizeBytes = fs.statSync(cleaned).size || 0;
    } catch {}
    const target = (lastCheckpointPos >= 0 && stepPos <= lastCheckpointPos) ? earlyImages : recentImages;
    const prev = target.get(key);
    if (!prev || (!prev.exists && exists)) {
      target.set(key, {
        path: cleaned,
        posixPath: norm,
        exists,
        sizeBytes,
        source: sourceDesc,
        stepPos
      });
    }
  };

  const scanArbitraryString = (str, sourceDesc, stepPos) => {
    if (!str || typeof str !== 'string') return;
    const trimmed = cleanArgString(str).trim();
    if (!trimmed) return;
    const normWhole = normalizeLocalFilePath(trimmed);
    if (normWhole && isLikelyStandaloneLocalPath(normWhole) && IMAGE_EXT_RE.test(normWhole)) {
      recordImg(normWhole, sourceDesc, stepPos);
      return;
    }
    for (const candidate of extractFilePathsFromText(trimmed)) {
      recordImg(candidate, sourceDesc, stepPos);
    }
  };

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    const content = typeof st.content === 'string' ? st.content : '';
    // Skip re-scanning our own injected compaction audit directives to avoid echoing report text
    if (!content.startsWith('[Context Compactor ·')) {
      for (const candidate of extractFilePathsFromText(content)) {
        recordImg(candidate, st.type || 'step', i);
      }
    }
    if (Array.isArray(st.tool_calls)) {
      for (const tc of st.tool_calls) {
        const args = tc?.args || {};
        for (const val of Object.values(args)) {
          if (typeof val === 'string') {
            scanArbitraryString(val, `tool:${tc.name}`, i);
          } else if (Array.isArray(val)) {
            for (const item of val) {
              if (typeof item === 'string') {
                scanArbitraryString(item, `tool:${tc.name}`, i);
              }
            }
          }
        }
      }
    }
  }

  // Also scan artifactDirectoryPath top-level & browser_sandbox for attached/generated screenshots
  if (session.artifactDirectoryPath && isDirectory(session.artifactDirectoryPath)) {
    const scanDirs = [
      session.artifactDirectoryPath,
      path.join(session.artifactDirectoryPath, 'browser_sandbox', 'references')
    ];
    for (const dir of scanDirs) {
      if (!isDirectory(dir)) continue;
      try {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isFile() && IMAGE_EXT_RE.test(entry.name)) {
            const full = path.join(dir, entry.name);
            const norm = toPosixPath(full);
            const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
            if (!earlyImages.has(key) && !recentImages.has(key)) {
              recentImages.set(key, {
                path: full,
                posixPath: norm,
                exists: true,
                sizeBytes: fs.statSync(full).size || 0,
                source: 'artifact_dir',
                stepPos: steps.length
              });
            }
          }
        }
      } catch {}
    }
  }

  return {
    earlyImages: [...earlyImages.values()],
    recentImages: [...recentImages.values()]
  };
}

function getGitStatusShort(cwd) {
  if (!cwd || !isDirectory(cwd)) return [];
  try {
    const out = execFileSync('git', ['status', '--short'], {
      cwd,
      encoding: 'utf-8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 20);
  } catch {
    return [];
  }
}

function auditSixPoints(usageInfo, triggerReason = 'manual') {
  const { steps, session, lastCheckpointPos, checkpointCount } = usageInfo;

  const userPrompts = [];
  const assistantReplies = [];
  let latestStepsChecklist = [];
  let checklistUpdatedAtPos = -1;
  let activeTurnFocus = '';
  let lastUserInputPos = -1;
  let lastFinalReplyPos = -1;
  let currentTurnToolCallsCount = 0;
  let hasFinalReplyInCurrentTurn = false;
  let lastToolCalledName = '';
  const terminalRuns = [];
  const filesTouched = new Map();
  let checkpointSummaryText = '';

  if (lastCheckpointPos >= 0 && steps[lastCheckpointPos]) {
    let cpContent = steps[lastCheckpointPos].content || '';
    if (
      (Array.isArray(steps[lastCheckpointPos].truncated_fields) &&
        steps[lastCheckpointPos].truncated_fields.includes('content')) ||
      cpContent.includes('<truncated ')
    ) {
      const fullStep = readFullStepByIndex(session.transcriptFullPath, steps[lastCheckpointPos].step_index);
      if (fullStep && typeof fullStep.content === 'string') {
        cpContent = fullStep.content;
      }
    }
    const sumMatch = /<summary>([\s\S]*?)<\/summary>/i.exec(cpContent);
    checkpointSummaryText = (sumMatch ? sumMatch[1] : cpContent).trim();
  }

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    const isActive = i > lastCheckpointPos;
    const type = st.type || '';
    let content = typeof st.content === 'string' ? st.content : '';

    if (type === 'USER_INPUT') {
      lastUserInputPos = i;
      lastToolCalledName = '';
      activeTurnFocus = '';
      currentTurnToolCallsCount = 0;
      hasFinalReplyInCurrentTurn = false;
      if (content.includes('<truncated ') && typeof st.step_index === 'number') {
        const fullUser = readFullStepByIndex(session.transcriptFullPath, st.step_index);
        if (fullUser && typeof fullUser.content === 'string') content = fullUser.content;
      }
      const cleaned = cleanUserPrompt(content);
      if (cleaned) {
        userPrompts.push({
          turnNumber: userPrompts.length + 1,
          stepIndex: typeof st.step_index === 'number' ? st.step_index : i,
          isActive,
          createdAt: st.created_at || '',
          text: cleaned
        });
      }
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(st.tool_calls) ? st.tool_calls : [];
      const stepStatus = typeof st.status === 'string' ? st.status : 'DONE';
      if (toolCalls.length === 0) {
        if (content.trim()) {
          assistantReplies.push({
            stepIndex: typeof st.step_index === 'number' ? st.step_index : i,
            isActive,
            preview: content.replace(/\s+/g, ' ').trim().slice(0, 260)
          });
        }
        if (stepStatus !== 'RUNNING' && stepStatus !== 'CANCELED' && stepStatus !== 'ERROR' && content.trim()) {
          // A completed non-tool reply ends the active tool loop and clears any transient update_focus text
          activeTurnFocus = '';
          lastFinalReplyPos = i;
          if (i > lastUserInputPos) {
            hasFinalReplyInCurrentTurn = true;
          }
        }
      } else if (i > lastUserInputPos) {
        currentTurnToolCallsCount += toolCalls.length;
        hasFinalReplyInCurrentTurn = false;
      }

      // Match GENERIC outputs immediately following this PLANNER_RESPONSE
      const generics = [];
      for (let j = i + 1; j < steps.length; j++) {
        const nt = steps[j].type || '';
        if (nt === 'PLANNER_RESPONSE' || nt === 'USER_INPUT' || nt === 'CHECKPOINT') break;
        if (nt === 'GENERIC') generics.push(steps[j]);
      }

      for (let k = 0; k < toolCalls.length; k++) {
        const tc = toolCalls[k];
        if (!tc || typeof tc !== 'object') continue;
        const name = tc.name || '';
        const args = tc.args || {};
        const genericOut = k < generics.length ? (generics[k].content || '') : '';

        if (name) {
          lastToolCalledName = name;
        }

        if (name === 'update_focus' && args.focus) {
          activeTurnFocus = cleanArgString(args.focus).trim();
        }

        if (name === 'update_steps' && args.steps) {
          let parsedSteps = args.steps;
          if (typeof parsedSteps === 'string') {
            try { parsedSteps = JSON.parse(parsedSteps); } catch {
              try { parsedSteps = JSON.parse(cleanArgString(parsedSteps)); } catch {}
            }
          }
          if (Array.isArray(parsedSteps)) {
            latestStepsChecklist = parsedSteps.map((s) => ({
              title: cleanArgString(s.title),
              status: cleanArgString(s.status)
            }));
            checklistUpdatedAtPos = i;
          }
        }

        if (name === 'run_command') {
          const cmd = cleanArgString(args.CommandLine || args.toolSummary || '').replace(/\s+/g, ' ').trim();
          const summary = cleanArgString(args.toolSummary || '').trim();
          const outBytes = estimateRawBytes(genericOut);
          const exitMatch = /Command exited with code\s+(-?\d+)/i.exec(genericOut);
          const exitCode = exitMatch ? parseInt(exitMatch[1], 10) : (generics[k]?.status === 'ERROR' ? 1 : 0);
          terminalRuns.push({
            stepPos: i,
            stepIndex: typeof st.step_index === 'number' ? st.step_index : i,
            isActive,
            summary: summary || cmd.slice(0, 72),
            commandPreview: cmd.slice(0, 120),
            outputBytes: outBytes,
            estTokens: Math.round(outBytes / 4),
            exitCode,
            wasFolded: genericOut.includes('[Context Compactor ·')
          });
        }

        if (name === 'write_file' || name === 'edit_file' || name === 'read_file') {
          const rawP = cleanArgString(args.Path || '').trim();
          if (rawP && !rawP.includes('.system_generated')) {
            const norm = toPosixPath(rawP);
            const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
            const prev = filesTouched.get(key) || {
              path: rawP,
              posixPath: norm,
              reads: 0,
              writes: 0,
              edits: 0,
              lastAction: name,
              isArtifact: Boolean(args.ArtifactMetadata)
            };
            if (name === 'read_file') prev.reads += 1;
            if (name === 'write_file') prev.writes += 1;
            if (name === 'edit_file') prev.edits += 1;
            prev.lastAction = name;
            filesTouched.set(key, prev);
          }
        }
      }
    }
  }

  // If lastUserInput was provided by hook stdin at turn start and not yet written to transcript.jsonl
  let liveHookStartedNewTurn = false;
  if (session.lastUserInput) {
    const cleanedLive = cleanUserPrompt(session.lastUserInput);
    if (
      cleanedLive &&
      (userPrompts.length === 0 || userPrompts[userPrompts.length - 1].text !== cleanedLive)
    ) {
      liveHookStartedNewTurn = true;
      lastUserInputPos = steps.length;
      lastToolCalledName = '';
      activeTurnFocus = '';
      currentTurnToolCallsCount = 0;
      hasFinalReplyInCurrentTurn = false;
      userPrompts.push({
        turnNumber: userPrompts.length + 1,
        stepIndex: steps.length,
        isActive: true,
        createdAt: new Date().toISOString(),
        text: cleanedLive
      });
    }
  }

  // 1. Current Goals & Key Constraints
  const primaryGoal = userPrompts.length > 0
    ? userPrompts[0].text.slice(0, 500)
    : '（当前对话尚无用户输入记录）';
  const latestGoal = userPrompts.length > 1
    ? userPrompts[userPrompts.length - 1].text.slice(0, 500)
    : primaryGoal;
  const { constraints, workspaceRuleFiles } = extractConstraintsFromPrompts(userPrompts, session.workspacePaths);

  // 2. Completed Work & Pending Issues
  const modifiedFilesList = [...filesTouched.values()].filter((f) => f.writes > 0 || f.edits > 0);
  const readOnlyFilesList = [...filesTouched.values()].filter((f) => f.writes === 0 && f.edits === 0);
  const doneSteps = latestStepsChecklist.filter((s) => s.status === 'done').map((s) => s.title);
  // Checklist items are only considered actively pending if no final turn-completion reply occurred after update_steps
  const checklistIsStillOpen = checklistUpdatedAtPos >= 0 && checklistUpdatedAtPos > lastFinalReplyPos;
  const pendingSteps = checklistIsStillOpen
    ? latestStepsChecklist
        .filter((s) => s.status !== 'done' && s.status !== 'skipped')
        .map((s) => `${s.title} (${s.status})`)
    : [];
  const failedCommands = terminalRuns.filter((r) => r.exitCode !== 0);
  const latestCommandRun = terminalRuns.length > 0 ? terminalRuns[terminalRuns.length - 1] : null;
  const unresolvedLastCommandError = Boolean(
    latestCommandRun &&
    latestCommandRun.exitCode !== 0 &&
    latestCommandRun.isActive &&
    latestCommandRun.stepPos > Math.max(lastUserInputPos, lastFinalReplyPos)
  );
  const awaitingUserAnswer = lastToolCalledName === 'ask_question';
  // True mid-turn interruption ONLY when tool execution has already started in the current turn and no final reply has been emitted yet
  const wasMidTurn = Boolean(
    !awaitingUserAnswer &&
    currentTurnToolCallsCount > 0 &&
    !hasFinalReplyInCurrentTurn
  );
  const hasNewPromptAwaitingFirstModelCall = Boolean(
    !awaitingUserAnswer &&
    userPrompts.length > 0 &&
    currentTurnToolCallsCount === 0 &&
    !hasFinalReplyInCurrentTurn
  );
  const unfinishedTaskState = {
    hasUnfinishedWork: Boolean(
      !awaitingUserAnswer && (pendingSteps.length > 0 || wasMidTurn || unresolvedLastCommandError)
    ),
    hasNewPromptAwaitingFirstModelCall,
    hasChecklistPendingSteps: pendingSteps.length > 0,
    pendingSteps,
    latestFocus: wasMidTurn ? activeTurnFocus : '',
    wasMidTurn,
    unresolvedLastCommandError,
    awaitingUserAnswer,
    activeUserGoal: latestGoal,
    totalStepsCount: steps.length
  };

  // 3. Older Chat Details
  const compactedPrompts = userPrompts.filter((p) => !p.isActive);
  const activePrompts = userPrompts.filter((p) => p.isActive);
  const olderPromptsSample = (compactedPrompts.length > 0 ? compactedPrompts : userPrompts.slice(0, Math.max(0, userPrompts.length - 1)))
    .slice(0, 5)
    .map((p) => `Turn #${p.turnNumber}: ${p.text.replace(/\s+/g, ' ').slice(0, 140)}`);

  // 4. Large Build Logs & Terminal Outputs
  const totalTerminalBytes = terminalRuns.reduce((acc, r) => acc + r.outputBytes, 0);
  const activeTerminalBytes = terminalRuns.filter((r) => r.isActive).reduce((acc, r) => acc + r.outputBytes, 0);
  const heaviestRuns = terminalRuns.slice().sort((a, b) => b.outputBytes - a.outputBytes).slice(0, 4);
  let archivedLogFiles = [];
  if (isDirectory(session.compactedLogsDir)) {
    try {
      archivedLogFiles = fs.readdirSync(session.compactedLogsDir)
        .map((name) => path.join(session.compactedLogsDir, name))
        .filter((p) => isFile(p));
    } catch {}
  }

  // 5. Subtle Features of Early Images
  const { earlyImages, recentImages } = collectImagesFromSession(steps, lastCheckpointPos, session);

  // 6. Local Code & Project Files
  const verifiedModifiedFiles = modifiedFilesList.map((f) => {
    const exists = isFile(f.path);
    let sizeBytes = 0;
    try { if (exists) sizeBytes = fs.statSync(f.path).size || 0; } catch {}
    return { ...f, exists, sizeBytes };
  });
  const verifiedReadFiles = readOnlyFilesList
    .filter((f) => !f.posixPath.includes('/builtin/skills/'))
    .slice(0, 12)
    .map((f) => ({ ...f, exists: isFile(f.path) }));

  const workspaceEntries = [];
  for (const ws of session.workspacePaths) {
    if (!ws || !isDirectory(ws)) continue;
    try {
      const names = fs.readdirSync(ws).slice(0, 20);
      workspaceEntries.push({ workspace: ws, entries: names });
    } catch {}
  }
  const gitStatusLines = getGitStatusShort(session.cwd);

  const audit = {
    generatedAt: new Date().toISOString(),
    triggerReason,
    conversationId: session.conversationId,
    metrics: {
      currentTokens: usageInfo.currentTokens,
      maxContextTokens: usageInfo.maxContextTokens,
      usagePercent: usageInfo.usagePercent,
      thresholdPercent: Math.round(usageInfo.thresholdRatio * 100),
      checkpointCount,
      nativeCompactTriggered: String(triggerReason || '').startsWith('native_checkpoint'),
      tokenSource: usageInfo.tokenSource,
      modelLabel: usageInfo.modelLabel
    },
    unfinishedTaskState,
    sixPoints: {
      point1_goalsAndConstraints: {
        primaryGoal,
        latestGoal,
        constraints,
        workspaceRuleFiles,
        preservedInCheckpoint: checkpointSummaryText ? checkpointSummaryText.length > 0 : true
      },
      point2_progressAndPending: {
        doneSteps,
        modifiedFilesCount: verifiedModifiedFiles.length,
        succeededCommandsCount: terminalRuns.length - failedCommands.length,
        pendingSteps,
        failedCommands: failedCommands.slice(-3)
      },
      point3_olderChatDetails: {
        totalTurns: userPrompts.length,
        compactedTurns: compactedPrompts.length,
        activeVerbatimTurns: activePrompts.length,
        olderPromptsSample,
        transcriptPath: session.transcriptPath,
        checkpointOverviewPreview: checkpointSummaryText.replace(/\s+/g, ' ').slice(0, 320)
      },
      point4_buildAndTerminalLogs: {
        totalCommands: terminalRuns.length,
        totalOutputBytes: totalTerminalBytes,
        totalEstTokens: Math.round(totalTerminalBytes / 4),
        activeOutputBytes: activeTerminalBytes,
        archivedLogFilesCount: archivedLogFiles.length,
        archivedLogsDir: session.compactedLogsDir,
        heaviestRuns
      },
      point5_earlyImageFeatures: {
        earlyImages,
        recentImages,
        warning: earlyImages.length > 0
          ? '早期轮次中的图片在上下文摘要后仅保留文本描述，像素级/排版/颜色等细微视觉特征需通过 read_file 重新读取原图核实。'
          : (recentImages.length > 0
            ? '当前对话包含近期视觉/图标资源文件，尚未被折叠丢失，原图均保存在本地磁盘可随时读取。'
            : '当前对话未上传或生成早期历史位图/截图，不存在图片细微特征丢失风险。')
      },
      point6_localCodeAndFiles: {
        workspaces: session.workspacePaths,
        workspaceEntries,
        modifiedFiles: verifiedModifiedFiles,
        referencedFiles: verifiedReadFiles,
        gitStatusLines,
        allModifiedExistOnDisk: verifiedModifiedFiles.every((f) => f.exists)
      }
    }
  };

  return audit;
}

function archiveHeavyActiveLogsDuringCompaction(usageInfo) {
  const { steps, lastCheckpointPos, session } = usageInfo;
  const newlyArchived = [];
  for (let i = Math.max(0, lastCheckpointPos + 1); i < steps.length; i++) {
    const st = steps[i];
    if (st.type !== 'PLANNER_RESPONSE' || !Array.isArray(st.tool_calls)) continue;
    const generics = [];
    for (let j = i + 1; j < steps.length; j++) {
      const nt = steps[j].type || '';
      if (nt === 'PLANNER_RESPONSE' || nt === 'USER_INPUT' || nt === 'CHECKPOINT') break;
      if (nt === 'GENERIC') generics.push(steps[j]);
    }
    const plannerStepNo = typeof st.step_index === 'number' ? st.step_index : i;
    for (let k = 0; k < st.tool_calls.length && k < generics.length; k++) {
      const tc = st.tool_calls[k];
      const gOut = generics[k]?.content || '';
      if (estimateRawBytes(gOut) >= 6000 && !gOut.includes('[Context Compactor ·')) {
        fs.mkdirSync(session.compactedLogsDir, { recursive: true });
        const genericStepNo = typeof generics[k]?.step_index === 'number'
          ? generics[k].step_index
          : `${plannerStepNo}_${k}`;
        const safeTool = String(tc.name || 'tool').replace(/[^a-zA-Z0-9_-]/g, '_');
        const logFile = path.join(
          session.compactedLogsDir,
          `archived_step_${plannerStepNo}_call${k}_g${genericStepNo}_${safeTool}.log`
        );
        if (!isFile(logFile)) {
          // Note: transcript.jsonl may have <truncated N bytes>; pull full step if available
          let fullOut = gOut;
          if (gOut.includes('<truncated ') && typeof generics[k].step_index === 'number') {
            const fullGeneric = readFullStepByIndex(session.transcriptFullPath, generics[k].step_index);
            if (fullGeneric && typeof fullGeneric.content === 'string') {
              fullOut = fullGeneric.content;
            }
          }
          fs.writeFileSync(logFile, fullOut, 'utf-8');
          newlyArchived.push(logFile);
        }
      }
    }
  }
  return newlyArchived;
}

function formatSixPointAuditMarkdown(audit) {
  const p = audit.sixPoints;
  const m = audit.metrics;
  const lines = [];

  lines.push(`# 已完成上下文压缩 · 六维上下文核查报告`);
  lines.push(
    `- **会话 ID**: \`${audit.conversationId || 'unknown'}\` | **模型**: ${m.modelLabel} | **触发原因**: \`${audit.triggerReason}\``
  );
  lines.push(
    `- **当前上下文状态**: \`${m.currentTokens.toLocaleString()} / ${m.maxContextTokens.toLocaleString()} tokens (${m.usagePercent}%)\`（插件预警压缩阈值: \`${m.thresholdPercent}%\`，累计原生 Checkpoint 数: \`${m.checkpointCount}\`）`
  );
  lines.push(
    m.nativeCompactTriggered
      ? `- **原生 \`/compact\` 截断状态**: **已触发**（系统原生 \`CHECKPOINT #${m.checkpointCount}\` 已将历史轮次截断为精简摘要，上下文窗口已实际释放）。`
      : `- **原生 \`/compact\` 截断状态**: **未触发**（受 Antigravity 安全架构限制，插件无法从后台直接调用前端 \`/compact\` 斜杠指令；当前已完成插件级大日志无损归档与 \`PostToolUse\` 实时输出折叠。如需立即截断历史消息释放窗口，可在输入框执行 \`/compact 继续当前任务\`，或待触及 100% 上限时由系统自动执行原生 Checkpoint）。`
  );
  lines.push('');

  // 1
  lines.push(`## 1. 当前目标、关键约束`);
  lines.push(`- **当前核心目标**: ${p.point1_goalsAndConstraints.primaryGoal}`);
  if (p.point1_goalsAndConstraints.latestGoal !== p.point1_goalsAndConstraints.primaryGoal) {
    lines.push(`- **最新跟进指令**: ${p.point1_goalsAndConstraints.latestGoal}`);
  }
  if (p.point1_goalsAndConstraints.constraints.length > 0) {
    lines.push(`- **提取到的关键约束 (${p.point1_goalsAndConstraints.constraints.length} 项)**:`);
    for (const c of p.point1_goalsAndConstraints.constraints) {
      lines.push(`  - ${c}`);
    }
  } else {
    lines.push(`- **关键约束**: 遵循系统默认安全与工程规范（无额外特殊文本约束）。`);
  }
  if (p.point1_goalsAndConstraints.workspaceRuleFiles.length > 0) {
    lines.push(
      `- **生效工作区规则文件**: ${p.point1_goalsAndConstraints.workspaceRuleFiles.map((f) => toFileMarkdownLink(f)).join(', ')}`
    );
  }
  lines.push('');

  // 2
  lines.push(`## 2. 已完成工作、待解决问题`);
  if (p.point2_progressAndPending.doneSteps.length > 0) {
    lines.push(`- **已完成步骤 (${p.point2_progressAndPending.doneSteps.length})**: ${p.point2_progressAndPending.doneSteps.join('；')}`);
  }
  lines.push(
    `- **已执行操作统计**: 已写入/修改文件 **${p.point2_progressAndPending.modifiedFilesCount}** 个，成功执行终端命令 **${p.point2_progressAndPending.succeededCommandsCount}** 次。`
  );
  if (p.point2_progressAndPending.pendingSteps.length > 0) {
    lines.push(`- **待完成/进行中事项**: ${p.point2_progressAndPending.pendingSteps.join('；')}`);
  } else if (audit.unfinishedTaskState?.wasMidTurn) {
    lines.push(
      `- **待完成/进行中事项**: 当前正处于用户任务执行中途${audit.unfinishedTaskState.latestFocus ? `（当前焦点: \`${audit.unfinishedTaskState.latestFocus}\`）` : ''}，压缩汇报后将自动继续完成剩余任务。`
    );
  } else {
    lines.push(`- **待完成/进行中事项**: 当前步骤清单无遗留阻塞项。`);
  }
  if (p.point2_progressAndPending.failedCommands.length > 0) {
    lines.push(
      `- **历史非零退出命令记录**: ${p.point2_progressAndPending.failedCommands.map((fc) => `Step ${fc.stepIndex} (${fc.summary}, exit=${fc.exitCode})`).join('；')}`
    );
  }
  lines.push('');

  // 3
  lines.push(`## 3. 较旧的聊天细节`);
  lines.push(
    `- **轮次分布**: 总对话轮次 **${p.point3_olderChatDetails.totalTurns}** 轮（其中已归档进 Checkpoint 的较旧轮次 **${p.point3_olderChatDetails.compactedTurns}** 轮，当前活跃窗口完整保留 **${p.point3_olderChatDetails.activeVerbatimTurns}** 轮）。`
  );
  if (p.point3_olderChatDetails.olderPromptsSample.length > 0) {
    lines.push(`- **早期聊天脉络摘要**:`);
    for (const s of p.point3_olderChatDetails.olderPromptsSample) {
      lines.push(`  - ${s}`);
    }
  } else {
    lines.push(`- **早期聊天脉络摘要**: 当前为首轮或短对话，全部用户输入仍在活跃上下文中完整保留。`);
  }
  if (p.point3_olderChatDetails.transcriptPath) {
    lines.push(
      `- **逐字回溯索引**: 较旧轮次原文已持久化保存在 ${toFileMarkdownLink(p.point3_olderChatDetails.transcriptPath, 'transcript.jsonl')}，可通过 \`inspect_compacted_history\` 或按行读取精确找回。`
    );
  }
  lines.push('');

  // 4
  lines.push(`## 4. 大量构建日志、终端输出`);
  lines.push(
    `- **终端与构建输出统计**: 累计执行命令 **${p.point4_buildAndTerminalLogs.totalCommands}** 次，终端总输出体量 **${(p.point4_buildAndTerminalLogs.totalOutputBytes / 1024).toFixed(1)} KB**（约 **${p.point4_buildAndTerminalLogs.totalEstTokens.toLocaleString()} tokens**），\`compacted_logs/\` 当前共无损归档大型终端/工具输出文件 **${p.point4_buildAndTerminalLogs.archivedLogFilesCount}** 个。`
  );
  if (p.point4_buildAndTerminalLogs.heaviestRuns.length > 0) {
    lines.push(`- **体量最大的终端调用**:`);
    for (const r of p.point4_buildAndTerminalLogs.heaviestRuns) {
      lines.push(
        `  - Step ${r.stepIndex}: \`${r.summary}\` — ${(r.outputBytes / 1024).toFixed(1)} KB (~${r.estTokens} tok, exit=${r.exitCode}${r.wasFolded ? ', 已自动折叠' : ''})`
      );
    }
  }
  if (p.point4_buildAndTerminalLogs.archivedLogFilesCount > 0) {
    lines.push(`- **归档日志目录**: ${toFileMarkdownLink(p.point4_buildAndTerminalLogs.archivedLogsDir, 'compacted_logs/')}`);
  }
  lines.push('');

  // 5
  lines.push(`## 5. 早期图片的细微特征`);
  lines.push(`- **核查结论**: ${p.point5_earlyImageFeatures.warning}`);
  if (p.point5_earlyImageFeatures.earlyImages.length > 0) {
    lines.push(`- **早期图片文件清单 (${p.point5_earlyImageFeatures.earlyImages.length})**:`);
    for (const img of p.point5_earlyImageFeatures.earlyImages) {
      lines.push(`  - ${toFileMarkdownLink(img.path)} (${img.exists ? `${(img.sizeBytes / 1024).toFixed(1)} KB，原图在盘可重读` : '原图路径不存在'})`);
    }
  }
  if (p.point5_earlyImageFeatures.recentImages.length > 0) {
    lines.push(`- **近期/会话内图像与图标资源 (${p.point5_earlyImageFeatures.recentImages.length})**:`);
    for (const img of p.point5_earlyImageFeatures.recentImages) {
      lines.push(`  - ${toFileMarkdownLink(img.path)} (${img.exists ? `${(img.sizeBytes / 1024).toFixed(1)} KB，原图完整` : '未找到文件'})`);
    }
  }
  lines.push('');

  // 6
  lines.push(`## 6. 本地代码、工程文件`);
  lines.push(
    `- **磁盘完整性校验**: 上下文压缩不修改工作区源码；本次会话写入/修改的 **${p.point6_localCodeAndFiles.modifiedFiles.length}** 个本地文件磁盘校验状态为 **${p.point6_localCodeAndFiles.allModifiedExistOnDisk ? '全部完整存在 (100%)' : '部分文件已被移动或删除'}**。`
  );
  if (p.point6_localCodeAndFiles.workspaces.length > 0) {
    lines.push(`- **当前工作区目录**: ${p.point6_localCodeAndFiles.workspaces.map((w) => toFileMarkdownLink(w)).join(', ')}`);
  }
  if (p.point6_localCodeAndFiles.modifiedFiles.length > 0) {
    lines.push(`- **已创建/修改的本地代码与工程文件**:`);
    for (const f of p.point6_localCodeAndFiles.modifiedFiles) {
      lines.push(`  - ${toFileMarkdownLink(f.path)} (${f.exists ? `${f.sizeBytes} bytes` : 'missing'}, writes=${f.writes}, edits=${f.edits})`);
    }
  } else if (p.point6_localCodeAndFiles.workspaceEntries.length > 0) {
    const firstWs = p.point6_localCodeAndFiles.workspaceEntries[0];
    lines.push(
      `- **工作区现有文件**: ${firstWs.entries.length > 0 ? firstWs.entries.join(', ') : '（当前工作区为空目录）'}`
    );
  }
  if (p.point6_localCodeAndFiles.gitStatusLines.length > 0) {
    lines.push(`- **Git 工作树变更摘要**: \`${p.point6_localCodeAndFiles.gitStatusLines.slice(0, 8).join(' | ')}\``);
  }

  return lines.join('\n');
}

async function executeCompactionAndAudit(sessionInput = {}, triggerReason = 'manual') {
  const usageInfo = await measureContextUsage(sessionInput);
  const newlyArchivedLogs = archiveHeavyActiveLogsDuringCompaction(usageInfo);
  const audit = auditSixPoints(usageInfo, triggerReason);
  const markdownReport = formatSixPointAuditMarkdown(audit);

  try {
    fs.mkdirSync(usageInfo.session.scratchDir, { recursive: true });
    fs.writeFileSync(usageInfo.session.latestCheckpointMdPath, markdownReport + '\n', 'utf-8');
    writeJsonAtomic(usageInfo.session.latestAuditJsonPath, audit);
  } catch {}

  return {
    usageInfo,
    newlyArchivedLogs,
    audit,
    markdownReport,
    checkpointFilePath: usageInfo.session.latestCheckpointMdPath,
    auditJsonPath: usageInfo.session.latestAuditJsonPath
  };
}

function searchCompactedHistory(sessionInput = {}, query = '', maxResults = 12) {
  const session = resolveSessionPaths(sessionInput);
  const q = String(query || '').trim().toLowerCase();
  const hits = [];

  // 1. Search archived logs in compactedLogsDir
  if (isDirectory(session.compactedLogsDir)) {
    for (const name of fs.readdirSync(session.compactedLogsDir)) {
      const fp = path.join(session.compactedLogsDir, name);
      if (!isFile(fp)) continue;
      try {
        const content = fs.readFileSync(fp, 'utf-8');
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
          if (!q || lines[i].toLowerCase().includes(q)) {
            hits.push({
              source: 'archived_log',
              file: fp,
              line: i + 1,
              snippet: lines[i].slice(0, 260)
            });
            if (!q) break;
          }
        }
      } catch {}
    }
  }

  // 2. Search transcript.jsonl for older prompts/replies
  if (isFile(session.transcriptPath)) {
    const { steps } = parseTranscriptSteps(session.transcriptPath);
    for (let i = 0; i < steps.length && hits.length < maxResults; i++) {
      const st = steps[i];
      if (st.type !== 'USER_INPUT' && st.type !== 'PLANNER_RESPONSE' && st.type !== 'CHECKPOINT') continue;
      const text = st.type === 'USER_INPUT' ? cleanUserPrompt(st.content || '') : (st.content || '');
      if (!text) continue;
      if (!q || text.toLowerCase().includes(q)) {
        const idx = q ? text.toLowerCase().indexOf(q) : 0;
        const start = Math.max(0, idx - 80);
        hits.push({
          source: 'transcript',
          stepIndex: typeof st.step_index === 'number' ? st.step_index : i,
          type: st.type,
          snippet: text.slice(start, start + 240).replace(/\s+/g, ' ')
        });
      }
    }
  }

  return {
    conversationId: session.conversationId,
    query,
    count: hits.length,
    hits
  };
}

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const convIdx = args.indexOf('--conversation');
    const convId = convIdx >= 0 && args[convIdx + 1] ? args[convIdx + 1] : undefined;
    const cwdIdx = args.indexOf('--cwd');
    const cwd = cwdIdx >= 0 && args[cwdIdx + 1] ? args[cwdIdx + 1] : process.cwd();
    const mode = args.includes('--status') ? 'status' : 'compact-audit';

    if (mode === 'status') {
      const usage = await measureContextUsage({ conversationId: convId, cwd });
      process.stdout.write(JSON.stringify({
        conversationId: usage.session.conversationId,
        currentTokens: usage.currentTokens,
        maxContextTokens: usage.maxContextTokens,
        usagePercent: usage.usagePercent,
        thresholdPercent: Math.round(usage.thresholdRatio * 100),
        reachedThreshold: usage.reachedThreshold,
        checkpointCount: usage.checkpointCount,
        tokenSource: usage.tokenSource,
        modelLabel: usage.modelLabel
      }, null, 2) + '\n');
    } else {
      const res = await executeCompactionAndAudit({ conversationId: convId, cwd }, 'cli_manual_compaction');
      process.stdout.write(res.markdownReport + '\n');
    }
  })().catch((err) => {
    console.error('[context-compactor] Error:', err);
    process.exit(1);
  });
}

function countTaskToolCallsAfterStep(steps, minStepArrayPos) {
  const META_ONLY_TOOLS = new Set(['update_focus', 'update_steps']);
  let count = 0;
  for (let i = Math.max(0, minStepArrayPos); i < steps.length; i++) {
    const st = steps[i];
    if (st.type !== 'PLANNER_RESPONSE' || !Array.isArray(st.tool_calls)) continue;
    for (const tc of st.tool_calls) {
      if (tc && tc.name && !META_ONLY_TOOLS.has(tc.name)) {
        count += 1;
      }
    }
  }
  return count;
}

module.exports = {
  DEFAULT_THRESHOLD_RATIO,
  loadPluginConfig,
  resolveSessionPaths,
  measureContextUsage,
  compressToolOutput,
  auditSixPoints,
  countTaskToolCallsAfterStep,
  formatSixPointAuditMarkdown,
  executeCompactionAndAudit,
  searchCompactedHistory,
  readJsonSafe,
  writeJsonAtomic,
  toFileMarkdownLink
};
