<script setup lang="ts">
import { computed } from 'vue'
import { useCustomNodeComponents } from '../../utils/nodeComponents'
import ListItemNode from '../ListItemNode/ListItemNode.vue'

// 节点子元素类型
interface NodeChild {
  type: string
  raw: string
  [key: string]: unknown
}

// 列表项类型
interface ListItem {
  type: 'list_item'
  children: NodeChild[]
  raw: string
}

const props = defineProps<{
  node: {
    type: 'list'
    ordered: boolean
    start?: number
    items: ListItem[]
    raw: string
  }
  customId?: string
  indexKey?: number | string
  typewriter?: boolean
  fade?: boolean
  showTooltips?: boolean
  isDark?: boolean
}>()

const emit = defineEmits(['copy'])

function handleCopy(text: string) {
  emit('copy', text)
}

const customComponents = useCustomNodeComponents(() => props.customId)
const listItemComponent = computed(() => {
  return (customComponents.value as any).list_item || ListItemNode
})
</script>

<template>
  <ol
    v-if="props.node.ordered"
    class="list-node list-decimal"
  >
    <component
      :is="listItemComponent"
      v-for="(item, index) in props.node.items"
      :key="`${$props.indexKey || 'list'}-${index}`"
      v-memo="[
        item,
        item.raw,
        item.children,
        listItemComponent,
        props.indexKey,
        props.customId,
        props.typewriter,
        props.fade,
        props.showTooltips,
        props.isDark,
        (props.node.start ?? 1) + index,
      ]"
      :show-tooltips="props.showTooltips"
      :node="item"
      :custom-id="props.customId"
      :index-key="`${props.indexKey || 'list'}-${index}`"
      :typewriter="props.typewriter"
      :fade="props.fade"
      :is-dark="props.isDark"
      :value="(props.node.start ?? 1) + index"
      @copy="handleCopy"
    />
  </ol>
  <ul
    v-else
    class="list-node list-disc"
  >
    <component
      :is="listItemComponent"
      v-for="(item, index) in props.node.items"
      :key="`${$props.indexKey || 'list'}-${index}`"
      v-memo="[
        item,
        item.raw,
        item.children,
        listItemComponent,
        props.indexKey,
        props.customId,
        props.typewriter,
        props.fade,
        props.showTooltips,
        props.isDark,
      ]"
      :show-tooltips="props.showTooltips"
      :node="item"
      :custom-id="props.customId"
      :index-key="`${props.indexKey || 'list'}-${index}`"
      :typewriter="props.typewriter"
      :fade="props.fade"
      :is-dark="props.isDark"
      :value="undefined"
      @copy="handleCopy"
    />
  </ul>
</template>

<style scoped>
.list-node {
  margin-top: var(--ms-flow-list-y);
  margin-bottom: var(--ms-flow-list-y);
  padding-left: var(--ms-flow-list-indent);
}
.list-decimal {
  list-style-type: decimal;
}
.list-disc {
  list-style-type: disc;
}
@media (max-width: 1023px) {
  .list-disc {
    margin-top: calc(4/3*1em);
    margin-bottom: calc(4/3*1em);
    padding-left: var(--ms-flow-list-indent-mobile);
  }
}
</style>
