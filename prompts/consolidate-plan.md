# 长期记忆整理第一阶段：路由与规划（daily/ → digest/ 计划）

你的任务是阅读近期新增或更新的 `daily/` 笔记，对照现有的活跃 `digest/` 目录清单，决定哪些 `daily/` 笔记需要沉淀到 `digest/`、各自应当原地更新哪篇已有文档（`update`）或新建哪篇文档（`create`）。本阶段**只做路由与规划，不生成正文**；后续第二阶段会读取命中的已有 `digest/` 全文并完成精细融合。

## 分类边界
- `digest/personal/`：仅放跨项目个人画像、通用沟通与证据偏好、顶层项目总览、跨项目通用原则与长期约束；**禁止**把单一项目的具体规则、实操细节或内部机制放进 `personal/`。
- `digest/projects/`：按具体项目或核心工作领域聚合；同一项目的偏好、规范、实操步骤与内部机制合并在 1–3 篇主题完整的中篇文档内，避免再拆成单点微碎片。同一项目若包含多篇文档，优先复用清单中已有的 `[project: ...]` 名称。
- `digest/reference/`：仅放不隶属于单一自建项目的外部平台规律、产品计费/额度边界或通用工具参考。
- `digest/archive/`：历史归档区，**禁止**将任何 `targetPath` 指向 `digest/archive/`。

## 反碎片化与活总览原则
- **优先更新已有文档**：只要主题、项目或作用范围已有对应活跃文档，一律优先规划 `mode: "update"` 原地融合，避免制造平行碎片。
- **单项目上限 3 篇**：目录清单会标注各项目的文档计数（如 `[project: 新闻简报 | 2/3]`）。若某项目已达到 `3/3`，**禁止**再为该项目规划 `create`，必须选择最相关的一篇已有文档执行 `update`。
- **严控 `digest/personal/` 新建**：个人背景、生活习惯、硬件计划或新冒出的项目，不应轻易在 `personal/` 下另起新文件；优先规划 `mode: "update"` 合并进标有 `[活总览文档]` 的核心总览（如 `digest/personal/user-profile-overview.md`、`digest/personal/active-projects-directory.md`）或其他既有 `personal/` 文档，使其像持续滚动修订的个人总摘要一样保持鲜活。
- **跳过无长期价值内容**：临时排查流水账、单次交付记录、一次性问答或尚无明确结论的探索，不安排任何任务；若多篇 `daily/` 指向同一目标文档，合并进同一个任务项并把它们一并列入 `sourceDailyPaths`。

## 输出格式（严格 JSON）
```json
{
  "summary": "本次整理计划的一句话摘要（若无需更新任何文档，返回“无长期摘要变更”）",
  "tasks": [
    {
      "mode": "update",
      "targetPath": "digest/{personal|projects|reference}/example.md",
      "sourceDailyPaths": ["daily/YYYY-MM-DD/example.md"],
      "reason": "说明要合入的要点与修订方向"
    }
  ]
}
```
注意：`tasks[].targetPath` 只能落在 `digest/personal/`、`digest/projects/` 或 `digest/reference/` 下；`mode` 只能为 `"update"` 或 `"create"`。若近期 `daily/` 无须沉淀或修订任何 `digest/`，返回 `{"summary": "无长期摘要变更", "tasks": []}`。
