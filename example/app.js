import createSearch, { startsWith } from "@andreasphil/js-inverted-index";
import { computePosition, flip, offset } from "@floating-ui/dom";
import { useMouse } from "@vueuse/core";
import { computed, createApp, nextTick, ref, useTemplateRef } from "vue";

const fruits = ["Apple", "Apricot", "Banana", "Blueberry", "Cherry", "Grape", "Mango"].map(
  (name, id) => ({ id: String(id), name }),
);

const { search, add } = createSearch({ fields: ["name"], tokenizer: startsWith });
add(fruits);

createApp({
  setup() {
    const term = ref("");
    const results = computed(() => (term.value ? search(term.value) : fruits));
    const { x, y } = useMouse();

    /** @type {Readonly<import("vue").ShallowRef<HTMLElement | null>>} */
    const button = useTemplateRef("button");
    /** @type {Readonly<import("vue").ShallowRef<HTMLElement | null>>} */
    const tooltip = useTemplateRef("tooltip");
    const showTooltip = ref(false);

    async function toggleTooltip() {
      showTooltip.value = !showTooltip.value;
      await nextTick();
      if (!button.value || !tooltip.value) return;

      const position = await computePosition(button.value, tooltip.value, {
        middleware: [offset(6), flip()],
      });
      Object.assign(tooltip.value.style, { left: `${position.x}px`, top: `${position.y}px` });
    }

    return { results, showTooltip, term, toggleTooltip, x, y };
  },

  template: `
    <h1>Minipack example</h1>
    <p>Mouse: {{ x }}, {{ y }}</p>
    <input v-model="term" placeholder="Search fruit" />
    <ul>
      <li v-for="fruit in results" :key="fruit.id">{{ fruit.name }}</li>
    </ul>
    <button ref="button" @click="toggleTooltip()">Toggle tooltip</button>
    <div v-if="showTooltip" ref="tooltip" class="tooltip">Positioned by Floating UI</div>
  `,
}).mount("#app");
