import katex from 'katex'
import MarkdownRender, { setKatexLoader } from 'markstream-vue'
import { createApp, h, nextTick, shallowRef } from 'vue'
import 'katex/dist/katex.min.css'
import 'markstream-vue/index.css'

setKatexLoader(() => Promise.resolve(katex))

const content = shallowRef('')
const final = shallowRef(false)

createApp({
  render: () => h(MarkdownRender, {
    content: content.value,
    final: final.value,
    fade: false,
    typewriter: false,
    viewportPriority: false,
  }),
}).mount('#app')

window.updateMarkdown = async (text, done = false) => {
  content.value = text
  final.value = done
  await nextTick()
}
