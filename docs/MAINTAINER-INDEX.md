# 柏宝绘维护索引

本页是二改版的入口地图，不重复安装说明。下面以 `0.3.9-retention.3` 为基准；[架构长文](../architecture.md)里仍有早期请求组装说明，绘图白名单、删楼回收和角色外貌以新版交接为准。

| 要查什么 | UI 与入口 | 主要逻辑和测试 |
| --- | --- | --- |
| 图库、旧图规则、删楼后遗留图片 | [图库](../src/pages/gallery/index.vue)、[清理诊断](../src/components/GalleryDiagnostics.vue)、[保留设置](../src/components/ImageRetention.vue) | [保留规则](../src/floor/retentionPolicy.ts)、[清理执行](../src/floor/retention.ts)、[删楼回收日志](../src/floor/deletionJournal.ts)、[楼层存储](../src/floor/storage.ts)；`src/floor/retention.test.ts`、`src/floor/storage.test.ts` |
| 绘图上下文、世界书白名单、实际 Tag 请求 | [设置](../src/pages/settings/index.vue)、[白名单选择器](../src/components/DrawingWorldBooks.vue)、[历史页](../src/pages/history/index.vue) | [条目身份](../src/autoTag/worldSelection.ts)、[上下文](../src/autoTag/context.ts)、[组装](../src/autoTag/prompt.ts)、[传输](../src/api/client.ts)；`src/pages/settings/whitelist.test.ts`、`src/api/currentPreset.test.ts` |
| 角色外貌、长期约束、AI 修改 | [外貌编辑页](../src/pages/characters/index.vue)、[AI 修改面板](../src/pages/characters/AppearanceAssist.vue) | [AI 修改](../src/autoTag/appearanceAssist.ts)、[聊天外貌](../src/state/charTags.ts)、[全局模板](../src/state/globalCharTags.ts)；`src/autoTag/appearanceAssist.test.ts` |
| 出图渠道、重绘和第三方接口 | [渠道页](../src/pages/backend/index.vue)、[楼层卡片](../src/floor/Card.vue) | [出图入口](../src/generate.ts)、[各渠道实现](../src/backends/)、[公开 API](../PUBLIC_API.md) |
| 插件启动、设置迁移、发布 | [启动入口](../src/index.ts)、[主面板](../src/App.vue)、[设置状态](../src/state/settings.ts) | [安装清单](../manifest.json)、[版本生成](../scripts/sync-version.mjs)、[上游同步脚本](../scripts/sync-upstream.sh)；请修改源码，不手改 `dist/` |

## 改之前先确认

- 图片是否被别的聊天、分支或 Swipe 引用，比楼号、时间和图库分类更重要。缺少来源证据就保留。测试用占位文件，不打开真实图库。
- Tag 请求的世界书白名单只管绘图，不能改变角色扮演原生注入；测试用模拟模型，别把真实正文或请求凭据写进日志。
- [这版改动、验收和回滚注意事项](maintenance-followup-retention.3.md)；[白名单迁移与预设兼容范围](maintenance-retention-context.md)。本地检查用 `pnpm typecheck` 和 `pnpm test`，构建命令见交接。
