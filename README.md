# Antigravity autocompact at 90%

[![License: MIT](https://img.shields.io/badge/License-MIT-amber.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-1.0.1-38bdf8.svg)](https://github.com/FYDsH3/Antigravity-autocompact-at-90/releases)
[![Platform](https://img.shields.io/badge/Antigravity-App%20%7C%20CLI%20%7C%20IDE-818cf8.svg)](https://antigravity.google)

专为 **Google Antigravity** 打造的 **90% 阈值自动上下文压缩、六维完整性核查与任务中途自动续接插件**（插件 ID：`context-compactor`）。

当长对话或大型工程重构的上下文窗口占用达到 **90%** 时，自动执行大日志无损折叠与结构化检查点归档；每次压缩完成后自动向用户汇报当前对话的 **6 项核心上下文内容**，并在长任务执行中途无缝继续完成剩余工作，绝不卡在汇报页等待人工敲回车。

---

## ✨ 核心功能

### 1. 90% 阈值全时自动检测与即时压缩 (`hooks.json`)
- **精确 Token 水位监测**：优先通过本机 Antigravity Language Server (`GetCascadeTrajectoryGeneratorMetadata`) 获取实时 `estimatedTokensUsed / maxContextTokens`，离线或 CLI 模式下自动回退至 `transcript.jsonl` Token 计量。
- **`PreInvocation` 全阶段即时响应**：不仅在新回合开头检查，在**多步连续工具调用的任意中间步**一旦跨过 **90%**（默认 `0.90`），立即执行大日志归档与结构化检查点快照 `scratch/compaction_checkpoint_latest.md`。
- **`PostToolUse` 实时大输出折叠 (`overwriteResult`)**：在上下文达到高水位（`≥ 90%`，或 `≥ 80%` 且单次终端输出 `> 20 KB`）时，自动把冗长的构建/终端/读取输出无损归档至 `scratch/compacted_logs/`，并在活跃上下文中替换为仅含退出码、错误告警行与首尾摘要的精简块（体积平均缩减约 80%）。
- **原生 `/compact` (`CHECKPOINT`) 自动联动与架构边界说明**：
  - **重要机制说明**：Antigravity 的 `/compact` 属于前端输入框专属斜杠指令（系统安全边界禁止后台插件、Hooks 或 RPC 直接代敲 `/compact` 截断内存历史；系统内置的原生自动截断固定在模型 `maxContextTokens` 100% 处触发）。
  - 因此本插件采用**双阶协同机制**：
    1. **90% 阈值阶段（插件级实时压缩与预归档）**：开启 `PostToolUse` `overwriteResult` 实时折叠后续大型终端/文件读取输出（直接削减进入上下文窗口的新增 Token），同时无损归档活跃大日志、输出 6 项核查快照，并提示可按需粘贴 `/compact 继续当前任务`。
    2. **原生 `/compact` / 100% 自动 `CHECKPOINT` 阶段（历史截断后全量核查）**：一旦检测到原生 `CHECKPOINT` 完成（历史 Token 实际大幅释放），插件第一时间自动核查压缩后状态、汇报 6 项内容并无缝继续未完成任务。

### 2. 压缩后 6 项强制核查与汇报
每次压缩完成后，Agent 会明确告知用户 **“已完成上下文压缩”**，并逐项汇报以下 **6 点在当前对话中的具体内容**：
1. **当前目标、关键约束**：初始任务目标、最新跟进指令、提取到的显式约束条件与工作区规则文件。
2. **已完成工作、待解决问题**：已完成步骤、已创建/修改文件数、成功命令数，以及进行中或待修复事项。
3. **较旧的聊天细节**：总对话轮次、已归档旧轮次与活跃保留轮次、早期对话脉络摘要，以及 `transcript.jsonl` 无损回溯链接。
4. **大量构建日志、终端输出**：累计终端执行次数、输出总体积、最重命令明细及 `compacted_logs/` 无损归档目录。
5. **早期图片的细微特征**：定位早期上传/生成的原图本地路径，提示需要像素级、颜色、小字排版等细微视觉特征时直接通过 `read_file` 重读原图。
6. **本地代码、工程文件**：校验本次会话创建/修改的全部本地代码与工程文件在磁盘上 100% 完好存在（上下文压缩绝不改动磁盘源码）。

### 3. 任务过程中压缩后自动继续执行未完成任务（双重保障）
- **第一重（同回合直连续接）**：自动识别压缩前是否处于任务中途（追踪 `update_steps` 中 `in_progress` / `pending` 步骤、`update_focus` 焦点、未修复的非零退出命令及尚未完结的用户请求），要求模型在输出 6 项报告的同时**在同一回合直接发起下一步工具调用**。
- **第二重（`Stop` 防中断守卫）**：若模型在任务中途压缩后仅输出了 6 点汇报文字而漏掉了工具调用，`Stop` 钩子会自动拦截停机（返回 `{"decision": "continue"}`，单次压缩最多触发 1 次防死循环保护，且遇到 `ask_question` 等待用户回答时自动放行），无缝拉回执行循环直至任务完成。

### 4. 内置 MCP 服务 (`context-compactor_compactor`) 与 `/context-compact` 技能
- `get_context_occupancy`：查看当前精确 Token 占用率、模型上限与距离 90% 自动压缩阈值的余量。
- `compact_and_audit_context`：随时手动触发上下文日志压缩归档并输出 6 项核查报告。
- `inspect_compacted_history`：按关键词从 `transcript.jsonl` 与 `compacted_logs/` 归档日志中精准找回被折叠的早期原话或完整编译报错。
- 斜杠命令：在输入框直接输入 `/context-compact` 即可按需调用。

---

## 🚀 安装与部署说明

前置依赖：本机已安装 **[Node.js](https://nodejs.org/)**（建议 v18+）与 **Google Antigravity**。

### 方式一：Windows 一键脚本部署（推荐）

从 [Releases 页面](https://github.com/FYDsH3/Antigravity-autocompact-at-90/releases) 下载单文件安装包 `自动压缩上下文插件一键部署.bat`（或克隆整个仓库），双击即可完成安装并自动执行三重健康自检：

| 脚本文件 | 功能说明 |
| --- | --- |
| `自动压缩上下文插件一键部署.bat` | **一键部署 / 更新**：同目录存在源码时优先同步本地源码至 `%USERPROFILE%\.gemini\config\plugins\context-compactor`；单独分发该 `.bat` 单文件时自动释放内置 Gzip+Base64 插件包，并自动完成 JSON、Hooks 与 MCP 握手自检。 |
| `强制内置包覆盖安装.bat` | **强制使用内置单文件包覆盖安装**：忽略本地源码，先清空已安装文件（自动保留 `compactor.config.json` 自定义配置），再从内置纯净包重新释放安装。适合本地改坏源码后一键恢复。 |
| `一键卸载清理.bat` | **一键卸载清理**：确认（Y/N）后删除已安装的插件文件，并自动清理各对话 `scratch/` 中由本插件生成的状态文件、`compacted_logs/` 归档日志与检查点快照。 |

命令行参数用法：
```bat
:: 默认安装 / 更新
自动压缩上下文插件一键部署.bat

:: 仅运行安装健康度自检
自动压缩上下文插件一键部署.bat --check

:: 强制忽略同目录源码，使用内置压缩包纯净覆盖安装
自动压缩上下文插件一键部署.bat --embedded-only

:: 卸载插件但保留历史会话中已归档的日志与快照（跳过确认与暂停）
一键卸载清理.bat --keep-data --yes --no-pause
```

### 方式二：跨平台 CLI / 手动安装（Windows / macOS / Linux）

使用 Antigravity CLI 验证并安装：
```bash
git clone https://github.com/FYDsH3/Antigravity-autocompact-at-90.git
agy plugin install ./Antigravity-autocompact-at-90
```

或直接将仓库目录复制到全局插件目录 `~/.gemini/config/plugins/context-compactor`：
```bash
mkdir -p ~/.gemini/config/plugins
git clone https://github.com/FYDsH3/Antigravity-autocompact-at-90.git ~/.gemini/config/plugins/context-compactor
```

> **生效提示**：插件默认自动启用，无需手改 `config.json`。若首次安装后桌面端 **Plugins > Installed** 界面缓存尚未刷新，刷新或重启一次 Antigravity 客户端即可显示插件卡片。

---

## ⚙️ 自定义阈值配置（可选）

默认在上下文占用达到 **`90%` (`0.90`)** 时自动触发。如需调整阈值，可在已安装插件目录 `~/.gemini/config/plugins/context-compactor/` 下新建 `compactor.config.json`（更新或重装插件时该文件会被自动保留）：

```json
{
  "thresholdRatio": 0.90,
  "proactiveFoldRatio": 0.80,
  "foldToolOutputThresholdBytes": 6000
}
```

也支持通过环境变量 `AGY_COMPACT_THRESHOLD=0.85` 临时覆盖触发比例。

---

## 🔒 关于 Antigravity 界面中的 Hooks 安全提示说明

在 Antigravity 的 **Plugins > Installed** 插件详情页中，所有包含 `hooks.json` 的插件都会展示系统内置的标准透明提示：

> *"Hooks run local commands automatically during agent lifecycle events with access to conversation context."*

这是正常的系统权限说明（**并非报错或异常**）：
1. **纯本地离线运行**：`scripts/hook-runner.cjs` 100% 在本机运行，不发起任何外部互联网请求，仅通过 `127.0.0.1` 回环地址向本机 Antigravity Language Server 查询当前会话的上下文窗口元数据。
2. **零工作区源码改动**：钩子对你的项目工程文件与 `transcript.jsonl` 均为**只读**访问，仅在当前会话专属的 `brain/<conversationId>/scratch/` 目录下保存折叠日志与检查点快照。

---

## 📁 目录结构

```text
Antigravity-autocompact-at-90/
├── plugin.json                         # Antigravity 插件清单
├── hooks.json                          # PreInvocation / PostToolUse / Stop 生命周期钩子配置
├── mcp_config.json                     # 本地 stdio MCP 服务配置
├── assets/
│   └── logo.svg                        # 90% AUTO 主题矢量图标
├── rules/
│   └── AGENTS.md                       # 压缩后 6 项汇报与任务无缝续接常驻规则
├── skills/
│   └── context-compact/
│       └── SKILL.md                    # /context-compact 斜杠命令技能
├── scripts/
│   ├── compactor-core.cjs              # 90% 阈值计量、日志折叠归档、六维审计与未完成任务识别核心
│   ├── hook-runner.cjs                 # 生命周期钩子执行器与 Stop 防中断续接守卫
│   └── mcp-server.cjs                  # JSON-RPC 2.0 MCP 工具服务端
├── 自动压缩上下文插件一键部署.bat         # Windows 单文件/源码双模一键部署脚本
├── 强制内置包覆盖安装.bat                 # 强制使用内置包纯净覆盖安装脚本
├── 一键卸载清理.bat                      # 一键卸载插件及清理运行数据脚本
├── LICENSE                             # MIT 开源许可证
└── README.md                           # 项目说明文档
```

---

## 📄 License

本项目基于 [MIT License](./LICENSE) 开源发布。Copyright © 2026 [FYDsH3](https://github.com/FYDsH3).
