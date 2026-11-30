# SQ-20261018 版本与执行索引

核对日期：2026-10-18，Asia/Shanghai。此索引区分线上事实、修复源码与研究源码，不能用文件名中的 H19/Round-006 推断协议相同。

| 对象 | 身份 / 状态 | 用途与限制 |
| --- | --- | --- |
| 生产别名 | `tradepulse-coral.vercel.app` | 2026-10-18 00:08 北京时间重新查询 Vercel 关联 deployment，目标 production / READY |
| 生产部署 | `dpl_FdjSWUBPmkF6kFeawn5PqJ1aN8dj` | 当前对应源码 `230c9301b8324446327c1274f4ba05089a4b4f99` |
| 修复基线 | `230c9301b8324446327c1274f4ba05089a4b4f99` | 分支 `codex/signal-quality-20261018`，从生产精确提交开始；本地实现不代表已上线 |
| 修复目录 | `E:/Codex/TradePulse/.worktrees/signal-quality-20261018` | 与用户原主工作区隔离；不合并后续研究版本 |
| 原主工作区 | `a9aedd06203cce8736fb58ff44dd8edfcce61325`，有既有未提交研究文件 | 缺少生产邮件/仪表盘模块；原文件保留 |
| 后续研究副本 | `.r34-work`，`f3756d1f1aa315a4a6ba0218bf34a98e223d3457` | 研究能力不等于生产已具备，不把其结果和线上提醒混合 |
| 线上信号规则 | `baseline-001` | 本轮不改入场、方向、评分、排名、五币种、参考止盈止损或有效时长 |
| 线上参考复盘 | `daily-review-001` | 固定参考 +2/-1R，未扣成本；本轮不覆盖已有结果 |

## SC-R6-001 的独立身份

- 版本：`research-r6-h19-trailing-v1`；候选：`R6-H19-HTF-ATR-TRAILING`。
- Plan SHA-256：`2a887cff74e557d2cbb3e359420a7ef3847254cd86b007a3c281d8a0c3324b33`。
- Gate SHA-256：`6c151bb961a63798d4672e165e40eef360441bfcf57cc6fc6e183e860dcc1fea`。
- 既有隔离执行来源：`3391ebd6d34f7c491abfff04601c1fbc11e08d7f`，路径 `E:/Codex/TradePulse/.tmp/sc-r6-001-source-7e7a14db`。
- 2026-10-18 检查其 `.tmp/sc-r6-001-history`，仅见 `study.json`（80,663,973 字节），未见资格记录、分钟窗口、正式执行锁或结果。因此不能称为完成准备或已产出绩效。
- 旧 Round-006/H19 名称不作为本协议身份；生产提交中的旧研究文件不自动满足本协议。
- 工程修复不在本分支重新执行收益；原执行合同 `E:/Codex/TradePulse/docs/SC_R6_001_EXECUTION.md` 保留原授权与一次执行规则。

## 当前执行边界

计划见 [SIGNAL_QUALITY_IMPROVEMENT_PLAN.md](SIGNAL_QUALITY_IMPROVEMENT_PLAN.md)。A0、A1、A2、A3 已依序完成本地验收，结果及切换边界见 [SIGNAL_QUALITY_ACCEPTANCE.md](SIGNAL_QUALITY_ACCEPTANCE.md)。本轮没有部署、发送真实邮件、应用生产迁移或更改冻结策略。

10 月 17 日生产统计是已保存的审查快照，不冒充 10 月 18 日实时收益；本轮版本检查未重新计算或挑选绩效结果。
