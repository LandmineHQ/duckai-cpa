<template>
  <figure class="themed-svg-figure">
    <img
      class="themed-svg-img themed-svg-light"
      :src="withBase(`/assets/svg/${name}-light.svg`)"
      :alt="alt"
      :loading="eager ? 'eager' : 'lazy'"
      decoding="async"
      :fetchpriority="eager ? 'high' : 'auto'"
    />
    <img
      class="themed-svg-img themed-svg-dark"
      :src="withBase(`/assets/svg/${name}-dark.svg`)"
      :alt="alt"
      :loading="eager ? 'eager' : 'lazy'"
      decoding="async"
      :fetchpriority="eager ? 'high' : 'auto'"
    />
    <figcaption v-if="caption" class="themed-svg-caption">{{ caption }}</figcaption>
  </figure>
</template>

<script setup>
import { withBase } from 'vitepress'

// Both themes are rendered and swapped by CSS in custom.css. Choosing `src`
// from useData().isDark would make the server-rendered HTML disagree with the
// first client render (hydration mismatch) and flash the wrong palette.
defineProps({
  name: { type: String, required: true },
  alt: { type: String, required: true },
  caption: { type: String, default: '' },
  eager: { type: Boolean, default: false }
})
</script>
