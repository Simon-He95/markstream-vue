---
title: 'TableNode 组件详解'
description: 'GFM 管道表格渲染为带列对齐、防溢出滚动的表格容器。它是 Markstream 流式 Markdown 渲染器中的内置基础块级节点组件，支持流式渐进渲染，可安全覆盖。'
keywords:
  - 'TableNode'
  - 'markstream 组件'
  - '基础块级 组件'
  - '流式 Markdown 渲染'
---

# TableNode 组件详解

<script setup>
import ComponentDetail from '../../.vitepress/theme/ComponentDetail.vue'
</script>

<ComponentDetail slug="table-node" />

GFM 表格在流式渲染期间和结束后都使用固定表格布局，新到达的内容不会重新分配列宽。可拖动表头分隔线调整列宽。行内公式比单元格更宽时，可以在公式区域内横向滚动查看完整内容，不会遮住相邻列。
