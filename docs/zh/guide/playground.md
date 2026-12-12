---
title: Playground 示例
description: 使用本地和在线 Markstream playground 快速复现渲染问题、对比框架接入，并验证修复结果。
keywords:
  - Playground
  - 示例演示
  - 本地调试
---

# Playground（示例演示）

仓库包含一个可交互的 `playground` 演示，用于本地调试和复现渲染问题。

## 在线演示

- Vue 3: https://markstream-vue.simonhe.me/
- React: https://markstream-react.pages.dev/
- Octane: https://markstream-octane.pages.dev/
- Solid: https://markstream-solid.pages.dev/
- React migration demo: https://markstream-react.pages.dev/migration-demo
- Nuxt: https://markstream-nuxt.pages.dev/
- Vue 2: https://markstream-vue2.pages.dev/

## 分享复现示例

把能触发问题的最小 Markdown 示例粘贴到 [Vue 3 实验页](https://markstream-vue.simonhe.me/test)，点击 **复制实验页链接**。用新的浏览器配置文件或[独立的 Chrome 桌面](https://cloudbrowser.tv/browser-in-browser)打开链接，确认接收者能够载入同一份示例。

如果按钮显示 **复制本地实验页链接**，示例就保存在当前浏览器配置文件中。可以缩短示例，直到实验页生成可分享的链接。也可以用 **复制 Issue 链接** 复制已填入 Markdown 的 GitHub issue 链接。如果链接太长而打不开，可以直接把 Markdown 粘贴到 issue 中。提交前请补上触发渲染问题的步骤和设置。

## 本地运行

运行演示：

```bash
pnpm install
pnpm play
# 打开终端中显示的网址（通常为 http://localhost:5173）
```

在演示中你可以尝试：

- 实时流式 Markdown 输入
- 渐进式 Mermaid
- 自定义组件映射
- stream-diffs 增强代码块集成示例

可直接打开的示例页面：

- `https://markstream-react.pages.dev/migration-demo`：面向 `react-markdown` 用户的 before / after 迁移演示

## Octane playground {#octane-playground}

打开 [线上 Octane playground](https://markstream-octane.pages.dev/)。源码位于 `playground-octane`，也可以在仓库根目录运行：

```bash
pnpm install
pnpm play:octane
# http://localhost:4176
```

Octane playground 与 React playground 对齐：包含流式对话控制、主题、自定义 `thinking` 节点、workers 和 `/test` 回归实验室，并通过 `octane` 与 `markstream-octane` 渲染。

- [Octane 包使用指南](https://github.com/Simon-He95/markstream-vue/tree/main/packages/markstream-octane)
- [playground-octane source](https://github.com/Simon-He95/markstream-vue/tree/main/playground-octane)

## Solid playground {#solid-playground}

打开 [线上 Solid playground](https://markstream-solid.pages.dev/)。源码位于 `playground-solid`，也可以在仓库根目录运行：

```bash
pnpm install
pnpm play:solid
# http://localhost:4178
```

支持 Controls、TPS／随机分片、主题、暂停／继续、源码编辑、全量恢复、长文档、HTML/SVG 与图表示例。`/line-number-handoff-check` 验证 pre → highlight 交接。

- [Solid 接入指南](/zh/guide/solid)
- [playground-solid source](https://github.com/Simon-He95/markstream-vue/tree/main/playground-solid)
