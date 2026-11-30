<script setup>
defineProps({ name: { type: String, required: true }, size: { type: Number, default: 20 } })

const paths = {
  overview: 'M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z',
  idea: 'M9 18h6m-5 4h4M8.2 14.5A6 6 0 1 1 15.8 14.5 2.4 2.4 0 0 0 15 16h-6a2.4 2.4 0 0 0-.8-1.5Z',
  business: 'M3 7h18v13H3zM8 7V4h8v3M3 12a22 22 0 0 0 18 0m-10 1h2',
  project: 'M3 6h7l2 3h9v11H3zm0 0V5a1 1 0 0 1 1-1h5l2 2h8a2 2 0 0 1 2 2v1',
  check: 'm5 12 4 4L19 6',
  queue: 'M8 5h13M8 12h13M8 19h13M3 5h.01M3 12h.01M3 19h.01',
  plus: 'M12 5v14M5 12h14',
  arrow: 'M4 12h15m-6-6 6 6-6 6',
  back: 'M20 12H5m6-6-6 6 6 6',
  chevron: 'm9 18 6-6-6-6',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  close: 'm6 6 12 12M6 18 18 6',
  file: 'M5 3h9l5 5v13H5zm9 0v6h5M8 13h8m-8 4h8',
  flask: 'M9 3h6m-5 0v7l-5 8a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-8V3M8 15h8',
  lock: 'M5 10h14v11H5zm3 0V7a4 4 0 0 1 8 0v3m-4 4v3',
  history: 'M3 12a9 9 0 1 1 2.5 6.3M3 5v7h7m2-5v5l3 2',
  run: 'm9 4 11 8-11 8z',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  upload: 'M12 16V4m-5 5 5-5 5 5M4 16v5h16v-5',
  settings: 'M5 7h14M5 17h14M9 4v6m6 4v6',
  menu: 'M3 6h18M3 12h18M3 18h18',
  logout: 'M11 4H4v16h7m-1-8h10m-4-4 4 4-4 4',
  shield: 'M12 22s7-3.4 7-10V5l-7-3-7 3v7c0 6.6 7 10 7 10Zm-3-10 2 2 4-4',
  calendar: 'M3 5h18v16H3zM7 3v4m10-4v4M3 10h18',
}
</script>

<template>
  <svg :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path :d="paths[name]" />
  </svg>
</template>
