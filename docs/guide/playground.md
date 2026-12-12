---
title: Playground
description: Explore local and online Markstream playgrounds to reproduce rendering issues, compare frameworks, and verify fixes quickly.
keywords:
  - markstream playground
  - reproduce rendering issues
  - online playground
  - compare frameworks
---

# Playground

This repository includes a playable demo under `/playground` that helps you test features locally and reproduce rendering issues.

## Online Playgrounds

- Vue 3: https://markstream-vue.simonhe.me/
- React: https://markstream-react.pages.dev/
- Octane: https://markstream-octane.pages.dev/
- Solid: https://markstream-solid.pages.dev/
- React migration demo: https://markstream-react.pages.dev/migration-demo
- Nuxt: https://markstream-nuxt.pages.dev/
- Vue 2: https://markstream-vue2.pages.dev/

## Share a reproduction

Paste the smallest Markdown sample that reproduces the problem into the [Vue 3 test lab](https://markstream-vue.simonhe.me/test). Use **复制实验页链接** (Copy test lab link). Open the copied URL in a fresh browser profile or [a separate Chrome desktop](https://cloudbrowser.tv/browser-in-browser) and check that it loads the same sample for the recipient.

If the button says **复制本地实验页链接** (Copy local test lab link), the sample is stored in the current browser profile. Shorten the sample until the lab gives you a shareable URL. You can also use **复制 Issue 链接** (Copy issue link) to copy a GitHub issue URL with the Markdown prefilled. If the URL is too long to open, paste the Markdown directly into the issue. Include the steps and settings that trigger the rendering problem.

## Running Locally

How to run the playground locally:

```bash
pnpm install
pnpm play
# Open the dev server shown in terminal (usually http://localhost:5173)
```

The playground demonstrates:

- Live streaming Markdown input with progressive Mermaid diagrams
- Custom components mapping and `setCustomComponents`
- stream-diffs streaming integration and code block examples

Example pages (open from the playground):

- `https://markstream-vue.simonhe.me/test` — shareable repro page for stress-testing streaming features (hosted demo)
- `https://markstream-react.pages.dev/migration-demo` — hosted before/after migration demo for `react-markdown` users
- `/markdown` — Markdown vs static rendering comparison

![Playground demo](/screenshots/playground-demo.svg)

If you want to add examples to the playground for documentation pages, keep them minimal and focused (the `playground/src/pages` folder is a good place to add pages).

Quick try — add a simple playground page by creating `playground/src/pages/quick-test.vue` and pasting a small test like:

```vue twoslash
<script setup lang="ts">
import MarkdownRender from 'markstream-vue'

const md = '# Quick playground test\n\nThis is a demo.'
</script>

<template>
  <MarkdownRender :content="md" />
</template>
```

## Octane playground {#octane-playground}

Try the [online Octane playground](https://markstream-octane.pages.dev/). The source is in `playground-octane`. Run it locally from the repository root:

```bash
pnpm install
pnpm play:octane
# http://localhost:4176
```

The Octane playground mirrors the React playground: streaming conversation controls, themes, a custom `thinking` node, workers, and the `/test` regression lab, rendered through `octane` and `markstream-octane`.

- [Octane package guide](https://github.com/Simon-He95/markstream-vue/tree/main/packages/markstream-octane)
- [playground-octane source](https://github.com/Simon-He95/markstream-vue/tree/main/playground-octane)

## Solid playground {#solid-playground}

Try the [online Solid playground](https://markstream-solid.pages.dev/). The source is in `playground-solid`. Run it locally from the repository root:

```bash
pnpm install
pnpm play:solid
# http://localhost:4178
```

Use Controls, TPS/random chunk delivery, themes, pause/resume, source editing, full restoration, long documents, HTML/SVG and diagram examples. `/line-number-handoff-check` checks the pre → highlight handoff.

- [Solid setup guide](/guide/solid)
- [playground-solid source](https://github.com/Simon-He95/markstream-vue/tree/main/playground-solid)
