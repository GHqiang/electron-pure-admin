<template>
  <QueuePanel />
</template>

<script setup>
import { defineAsyncComponent } from "vue";
defineOptions({ name: "queueManage" });
// Keep the legacy component outside the views glob and out of the dedicated build.
const QueuePanel = defineAsyncComponent(
  __DUAL_RUN__
    ? () => import("@/components/ValidationPanel.vue")
    : () => import("@/components/LegacyQueueManage.vue")
);
</script>
