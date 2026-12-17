<template>
  <el-card class="validation">
    <h2>双机验证 · {{ type }}</h2>
    <p>mayi、mangguo · 报价、待出票、出票</p>
    <p aria-live="polite">状态　<strong>{{ state.status }}</strong></p>
    <el-alert v-if="state.status === '异常'" title="请暂停并联系技术" type="error" :closable="false" />
    <div class="actions">
      <el-button v-if="state.status === '未开始'" type="primary" :loading="state.busy"
        @click="startValidation()">开始验证</el-button>
      <el-button v-if="state.status === '已暂停'" type="primary" :loading="state.busy"
        @click="startValidation()">继续验证</el-button>
      <el-button v-if="state.busy || ['运行中', '异常'].includes(state.status)"
        type="danger" @click="pauseValidation()">暂停验证</el-button>
    </div>
    <p v-if="state.status === '已暂停'">请等待技术确认后再继续。</p>
    <p>同设备两窗口请按手册同步暂停或继续；暂停本窗口会自动释放拉单归属。</p>
    <details>
      <summary>技术核对</summary>
      <p>实例 {{ instance }}</p>
      <p v-if="state.roles">当前归属 {{ state.roles }}</p>
      <el-button v-if="['未开始','已暂停'].includes(state.status)" :disabled="state.busy"
        @click="startValidation(true)">双机预检（不启动队列）</el-button>
      <p>{{ state.report }}</p>
    </details>
  </el-card>
</template>
<script setup>
import { validation as state, startValidation, pauseValidation } from "@/common/core/validationQueues";
import { getInstanceAppType, getInstanceId } from "@/utils/utils";
const type = getInstanceAppType();
const instance = getInstanceId();
</script>
<style scoped>
.validation { max-width: 760px; margin: 32px auto; line-height: 2; }
.actions { margin: 20px 0; }
summary { cursor: pointer; }
</style>
