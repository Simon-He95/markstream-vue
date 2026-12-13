---
title: 'TableNode component'
description: 'GFM pipe tables render as an overflow-safe `<table>` wrapper with aligned columns. Built-in Basic Blocks node component of the Markstream streaming Markdown renderer, with a live preview, override notes, and related components.'
keywords:
  - 'TableNode'
  - 'markstream component'
  - 'basic node'
  - 'streaming markdown'
---

# TableNode component

<script setup>
import ComponentDetail from '../.vitepress/theme/ComponentDetail.vue'
</script>

<ComponentDetail slug="table-node" />

GFM tables keep a fixed layout during and after streaming, so incoming content does not redistribute column widths. Drag a header divider to resize its columns. Inline formulas that are wider than their cell are clipped horizontally rather than covering the next column. Widen the formula's column to reveal more of it.
