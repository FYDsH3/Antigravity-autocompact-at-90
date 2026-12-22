'use strict';

const {
  measureContextUsage,
  executeCompactionAndAudit,
  searchCompactedHistory
} = require('./compactor-core.cjs');

const SERVER_INFO = {
  name: 'context-compactor',
  version: '1.0.0'
};

const TOOLS = [
  {
    name: 'get_context_occupancy',
    description: '获取当前对话的精确上下文 Token 占用量、模型最大上下文上限、占用百分比、是否达到 90% 自动压缩阈值以及原生压缩 Checkpoint 次数。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: '可选：目标会话 UUID；省略时自动检测当前活跃会话。'
        },
        cwd: {
          type: 'string',
          description: '可选：当前工作区绝对路径。'
        }
      }
    }
  },
  {
    name: 'compact_and_audit_context',
    description: '立即对当前对话执行上下文压缩归档（无损归档大型构建/终端日志并生成结构化检查点快照），并按 6 项清单（1.当前目标与关键约束 2.已完成工作与待解决问题 3.较旧的聊天细节 4.大量构建日志与终端输出 5.早期图片的细微特征 6.本地代码与工程文件）生成完整核查报告。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: '可选：目标会话 UUID；省略时自动检测当前活跃会话。'
        },
        cwd: {
          type: 'string',
          description: '可选：当前工作区绝对路径。'
        }
      }
    }
  },
  {
    name: 'inspect_compacted_history',
    description: '在压缩完成后的历史对话记录 (transcript.jsonl) 与已折叠归档的终端/构建日志 (compacted_logs/) 中按关键词检索，精确找回较旧的聊天细节或完整构建输出。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '检索关键词（留空则返回最近的归档摘要）。'
        },
        conversationId: {
          type: 'string',
          description: '可选：目标会话 UUID。'
        },
        maxResults: {
          type: 'integer',
          description: '最多返回匹配条数（默认 12）。'
        }
      }
    }
  }
];

let useContentLengthFraming = false;

function sendRpcMessage(msgObj) {
  const json = JSON.stringify(msgObj);
  if (useContentLengthFraming) {
    const byteLen = Buffer.byteLength(json, 'utf-8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + '\n');
  }
}

async function handleRpcRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications have no id
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      const clientProto = params?.protocolVersion || '2024-11-05';
      sendRpcMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientProto,
          capabilities: {
            tools: {}
          },
          serverInfo: SERVER_INFO
        }
      });
      return;
    }

    if (method === 'ping') {
      sendRpcMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendRpcMessage({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS }
      });
      return;
    }

    if (method === 'tools/call') {
      const name = params?.name || '';
      const args = params?.arguments || {};

      if (name === 'get_context_occupancy') {
        const usage = await measureContextUsage({
          conversationId: args.conversationId,
          cwd: args.cwd
        });
        const payload = {
          conversationId: usage.session.conversationId,
          model: usage.modelLabel,
          currentTokens: usage.currentTokens,
          maxContextTokens: usage.maxContextTokens,
          usagePercent: usage.usagePercent,
          thresholdPercent: Math.round(usage.thresholdRatio * 100),
          thresholdTokens: usage.thresholdTokens,
          reached90PctThreshold: usage.reachedThreshold,
          remainingTokensBeforeAutoCompact: Math.max(0, usage.thresholdTokens - usage.currentTokens),
          checkpointCount: usage.checkpointCount,
          tokenSource: usage.tokenSource,
          breakdownGroups: usage.breakdownGroups
        };
        sendRpcMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }]
          }
        });
        return;
      }

      if (name === 'compact_and_audit_context') {
        const res = await executeCompactionAndAudit(
          {
            conversationId: args.conversationId,
            cwd: args.cwd
          },
          'mcp_tool_compaction'
        );
        sendRpcMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: res.markdownReport }]
          }
        });
        return;
      }

      if (name === 'inspect_compacted_history') {
        const res = searchCompactedHistory(
          { conversationId: args.conversationId },
          args.query || '',
          Number(args.maxResults) > 0 ? Number(args.maxResults) : 12
        );
        sendRpcMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }]
          }
        });
        return;
      }

      sendRpcMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unknown tool: ${name}` }
      });
      return;
    }

    sendRpcMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    });
  } catch (err) {
    sendRpcMessage({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err)
      }
    });
  }
}

let buffer = Buffer.alloc(0);

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);

  while (buffer.length > 0) {
    const preview = buffer.subarray(0, Math.min(64, buffer.length)).toString('utf-8');
    if (/^Content-Length:/i.test(preview)) {
      useContentLengthFraming = true;
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) break;
      const headerStr = buffer.subarray(0, headerEnd).toString('utf-8');
      const m = /Content-Length:\s*(\d+)/i.exec(headerStr);
      const len = m ? parseInt(m[1], 10) : 0;
      const totalNeeded = headerEnd + 4 + len;
      if (buffer.length < totalNeeded) break;
      const bodyStr = buffer.subarray(headerEnd + 4, totalNeeded).toString('utf-8');
      buffer = buffer.subarray(totalNeeded);
      try {
        void handleRpcRequest(JSON.parse(bodyStr));
      } catch {}
    } else {
      const nlIdx = buffer.indexOf('\n');
      if (nlIdx < 0) break;
      const line = buffer.subarray(0, nlIdx).toString('utf-8').trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (!line) continue;
      try {
        void handleRpcRequest(JSON.parse(line));
      } catch {}
    }
  }
});
