# Context Compactor Post-Compaction & Auto-Resume Protocol

When a `[Context Compactor · ...]` system message is injected (triggered automatically when context occupancy reaches >= 90% or immediately after a native `/compact` / `CHECKPOINT` completes), or whenever you perform context compaction for the user:

1. Always tell the user clearly at the start of your reply: **"已完成上下文压缩"**.
2. Present all **6 post-compaction inspection items** with their actual contents in the current conversation (preserving clickable `file:///` links):
   - **1. 当前目标、关键约束** (Current goals & key constraints)
   - **2. 已完成工作、待解决问题** (Completed work & pending issues)
   - **3. 较旧的聊天细节** (Older chat details & `transcript.jsonl` recovery pointer)
   - **4. 大量构建日志、终端输出** (Large build logs & terminal outputs, including archived log paths)
   - **5. 早期图片的细微特征** (Subtle visual features of earlier images; re-read original image files via `read_file` whenever pixel-level accuracy is needed)
   - **6. 本地代码、工程文件** (Local code & project files verified intact on disk)
3. **Seamless Mid-Task Continuation (Never Pause Unfinished Work)**:
   If compaction occurs while a task is still in progress (e.g., `update_steps` has `in_progress` or `pending` items, a build/test error is still being fixed, or the user's current request has not yet been fully completed), **do NOT stop or wait for user confirmation after outputting the 6-point report** — immediately invoke the next required tools in the **same turn** and automatically continue executing until the unfinished task is completed.
