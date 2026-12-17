<!-- 运行配置页（T0-3）-->
<!-- 关联设计：doc/plans/2026-12-16-T0-2-运行配置中心服务端详细设计.md -->
<!-- 权限：仅管理员(rule=1)与内部角色(rule=2)可改；其他角色只读（服务端同样校验） -->
<template>
  <div class="run-config-page">
    <el-container>
      <el-main>
        <!-- 本实例状态 -->
        <el-card shadow="never" class="instance-card">
          <div class="instance-card__row">
            <span>设备：{{ deviceId }}</span>
            <span>实例：{{ instanceId }}</span>
            <span>app_type：{{ appType }}</span>
            <span>已生效版本：{{ runConfigStore.version }}</span>
            <span>服务端版本：{{ runConfigStore.serverVersion }}</span>
            <span>最近拉取：{{ lastPullText }}</span>
            <span>回执：{{ runConfigStore.lastApplyResult || "-" }}</span>
            <el-button size="small" @click="pullNow">立即拉取</el-button>
          </div>
          <el-alert
            v-if="runConfigStore.conflicts.length"
            type="warning"
            :closable="false"
            show-icon
            :title="`实例归属冲突（仅告警，不阻断）：${conflictText}`"
          />
          <el-alert
            v-if="runConfigStore.rejected.length"
            type="error"
            :closable="false"
            show-icon
            :title="`服务端拒绝下发 ${runConfigStore.rejected.length} 项非法配置：${rejectedText}`"
          />
          <el-alert
            v-if="!canWrite"
            type="info"
            :closable="false"
            show-icon
            title="当前账号只读：仅管理员与内部角色可修改运行配置"
          />
        </el-card>

        <el-tabs v-model="activeTab" @tab-change="handleTabChange">
          <!-- 配置项 -->
          <el-tab-pane label="配置项" name="config">
            <div class="search-panel">
              <el-form
                class="search-panel__form"
                :model="searchForm"
                label-width="76px"
                @keyup.enter="loadConfigs"
              >
                <el-form-item label="维度">
                  <el-select
                    v-model="searchForm.scope_type"
                    placeholder="全部"
                    clearable
                  >
                    <el-option
                      v-for="item in scopeTypeOptions"
                      :key="item"
                      :value="item"
                      :label="item"
                    />
                  </el-select>
                </el-form-item>
                <el-form-item label="维度取值">
                  <el-input v-model="searchForm.scope_key" clearable />
                </el-form-item>
                <el-form-item label="配置项">
                  <el-input
                    v-model="searchForm.config_key"
                    placeholder="支持模糊搜索"
                    clearable
                  />
                </el-form-item>
                <el-form-item label="状态">
                  <el-select
                    v-model="searchForm.status"
                    placeholder="全部"
                    clearable
                  >
                    <el-option :value="1" label="启用" />
                    <el-option :value="0" label="停用" />
                    <el-option :value="3" label="已删除" />
                  </el-select>
                </el-form-item>
                <el-form-item label="仅草稿">
                  <el-switch v-model="searchForm.only_draft" />
                </el-form-item>
              </el-form>
            </div>

            <div class="page-toolbar">
              <div class="page-toolbar__group">
                <el-button
                  type="primary"
                  :disabled="!canWrite"
                  @click="openCreateDialog"
                >
                  新增配置项
                </el-button>
                <el-button
                  type="success"
                  :disabled="!canWrite || !publishableRows.length"
                  @click="batchPublish"
                >
                  发布选中草稿（{{ publishableRows.length }}）
                </el-button>
              </div>
              <div class="page-toolbar__group">
                <el-button type="primary" @click="loadConfigs">查询</el-button>
                <el-button @click="resetSearch">重置</el-button>
              </div>
            </div>

            <el-table
              class="page-table"
              :data="configList"
              border
              stripe
              show-overflow-tooltip
              @selection-change="handleSelectionChange"
            >
              <el-table-column type="selection" width="55" />
              <el-table-column prop="id" label="ID" width="70" />
              <el-table-column label="维度" width="190">
                <template #default="scope">
                  {{ scope.row.scope_type
                  }}{{ scope.row.scope_key ? ` / ${scope.row.scope_key}` : "" }}
                </template>
              </el-table-column>
              <el-table-column
                prop="config_key"
                label="配置项"
                min-width="230"
              />
              <el-table-column label="说明" min-width="220">
                <template #default="scope">
                  {{ describeKey(scope.row.config_key) }}
                </template>
              </el-table-column>
              <el-table-column label="已发布值" min-width="150">
                <template #default="scope">
                  <span v-if="scope.row.published">{{
                    scope.row.config_value
                  }}</span>
                  <el-tag v-else type="info">未发布</el-tag>
                </template>
              </el-table-column>
              <el-table-column label="草稿值" min-width="150">
                <template #default="scope">
                  <el-tag v-if="scope.row.draft_value !== null" type="warning">
                    {{ scope.row.draft_value }}
                  </el-tag>
                  <span v-else>-</span>
                </template>
              </el-table-column>
              <el-table-column label="状态" width="90" align="center">
                <template #default="scope">
                  <el-tag :type="statusTagType(scope.row.status)">
                    {{ statusText(scope.row.status) }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column prop="version" label="版本" width="80" />
              <el-table-column prop="updated_by" label="更新人" width="100" />
              <el-table-column prop="updated_at" label="更新时间" width="170" />
              <el-table-column
                label="操作"
                width="330"
                fixed="right"
                align="center"
              >
                <template #default="scope">
                  <el-button
                    size="small"
                    type="primary"
                    :disabled="!canWrite"
                    @click="openEditDialog(scope.row)"
                  >
                    编辑草稿
                  </el-button>
                  <el-button
                    size="small"
                    type="success"
                    :disabled="!canWrite || scope.row.draft_value === null"
                    @click="publishRow(scope.row)"
                  >
                    发布
                  </el-button>
                  <el-button
                    size="small"
                    :disabled="!canWrite || !scope.row.published"
                    @click="rollbackRow(scope.row)"
                  >
                    回滚
                  </el-button>
                  <el-button
                    size="small"
                    :disabled="!canWrite || scope.row.draft_value === null"
                    @click="discardRow(scope.row)"
                  >
                    丢弃草稿
                  </el-button>
                  <el-button size="small" @click="openLogs(scope.row)">
                    审计
                  </el-button>
                </template>
              </el-table-column>
            </el-table>

            <el-pagination
              class="page-pagination"
              :current-page="currentPage"
              :page-size="pageSize"
              :page-sizes="[20, 50, 100, 200]"
              :total="totalNum"
              layout="total, sizes, prev, pager, next, jumper"
              background
              @size-change="handleSizeChange"
              @current-change="handleCurrentChange"
            />
          </el-tab-pane>

          <!-- 实例生效状态 -->
          <el-tab-pane label="实例生效状态" name="instance">
            <div class="page-toolbar">
              <div class="page-toolbar__group">
                <span>服务端版本：{{ instanceData.serverVersion }}</span>
              </div>
              <div class="page-toolbar__group">
                <el-button type="primary" @click="loadInstances">刷新</el-button>
              </div>
            </div>
            <el-alert
              v-for="item in instanceData.conflicts"
              :key="item.appType"
              type="warning"
              :closable="false"
              show-icon
              :title="`归属冲突：app_type=${item.appType} 同时活跃于 ${item.instances.join('、')}`"
            />
            <el-table
              class="page-table"
              :data="instanceData.instanceList"
              border
              stripe
              show-overflow-tooltip
            >
              <el-table-column prop="device_id" label="设备" min-width="150" />
              <el-table-column prop="instance_id" label="实例" min-width="200" />
              <el-table-column prop="app_type" label="app_type" width="140" />
              <el-table-column label="已生效版本" width="120" align="center">
                <template #default="scope">
                  {{ scope.row.config_version ?? "-" }}
                </template>
              </el-table-column>
              <el-table-column label="是否落后" width="110" align="center">
                <template #default="scope">
                  <el-tag :type="scope.row.behind ? 'danger' : 'success'">
                    {{ scope.row.behind ? "落后" : "最新" }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column label="回执结果" width="110" align="center">
                <template #default="scope">
                  {{ scope.row.apply_result || "-" }}
                </template>
              </el-table-column>
              <el-table-column
                prop="apply_message"
                label="回执说明"
                min-width="200"
              />
              <el-table-column prop="applied_at" label="生效时间" width="170" />
              <el-table-column prop="last_seen_at" label="最后心跳" width="170" />
              <el-table-column label="在线" width="90" align="center">
                <template #default="scope">
                  <el-tag :type="scope.row.active ? 'success' : 'info'">
                    {{ scope.row.active ? "活跃" : "离线" }}
                  </el-tag>
                </template>
              </el-table-column>
            </el-table>
          </el-tab-pane>

          <!-- 清缓存指令 -->
          <el-tab-pane label="清缓存指令" name="command">
            <div class="search-panel">
              <el-form class="search-panel__form" :inline="true">
                <el-form-item label="app_name">
                  <el-input
                    v-model="commandForm.app_name"
                    placeholder="如 wanda"
                    clearable
                  />
                </el-form-item>
                <el-form-item label="备注">
                  <el-input v-model="commandForm.remark" clearable />
                </el-form-item>
                <el-form-item>
                  <el-button
                    type="primary"
                    :disabled="!canWrite"
                    @click="createClearCacheCommand"
                  >
                    下发清缓存指令
                  </el-button>
                  <el-button @click="loadCommands">刷新</el-button>
                </el-form-item>
              </el-form>
            </div>
            <el-alert
              type="info"
              :closable="false"
              show-icon
              class="command-tip"
              title="状态「活跃实例已回执」(status=1) 仅代表 10 分钟内活跃实例均已回执，不代表全部成功；请展开核对各实例 result（ok / failed / skipped）与清除条数。"
            />
            <el-table
              class="page-table"
              :data="commandList"
              border
              stripe
              show-overflow-tooltip
              row-key="id"
            >
              <el-table-column type="expand">
                <template #default="scope">
                  <el-table
                    :data="scope.row.ackList"
                    border
                    size="small"
                    show-overflow-tooltip
                  >
                    <el-table-column prop="device_id" label="设备" />
                    <el-table-column prop="instance_id" label="实例" />
                    <el-table-column prop="app_type" label="app_type" />
                    <el-table-column label="结果" width="100" align="center">
                      <template #default="ackScope">
                        <el-tag
                          :type="getAckResultTagType(ackScope.row.result)"
                          size="small"
                        >
                          {{ ackScope.row.result }}
                        </el-tag>
                      </template>
                    </el-table-column>
                    <el-table-column label="清除条数" width="100" align="center">
                      <template #default="ackScope">
                        {{ ackScope.row.cleared_count ?? "-" }}
                      </template>
                    </el-table-column>
                    <el-table-column prop="message" label="说明" />
                    <el-table-column prop="acked_at" label="回执时间" />
                  </el-table>
                </template>
              </el-table-column>
              <el-table-column prop="id" label="ID" width="70" />
              <el-table-column
                prop="command_type"
                label="指令"
                min-width="200"
              />
              <el-table-column prop="scope_key" label="app_name" width="140" />
              <el-table-column label="状态" width="145" align="center">
                <template #default="scope">
                  <el-tag :type="commandStatusTagType(scope.row)">
                    {{ commandStatusText(scope.row) }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column label="回执统计" min-width="200" align="center">
                <template #default="scope">
                  <div class="ack-summary">
                    <span>共 {{ summarizeCommand(scope.row).total }}</span>
                    <el-tag
                      v-if="summarizeCommand(scope.row).ok"
                      size="small"
                      type="success"
                    >
                      ok {{ summarizeCommand(scope.row).ok }}
                    </el-tag>
                    <el-tag
                      v-if="summarizeCommand(scope.row).failed"
                      size="small"
                      type="danger"
                    >
                      failed {{ summarizeCommand(scope.row).failed }}
                    </el-tag>
                    <el-tag
                      v-if="summarizeCommand(scope.row).skipped"
                      size="small"
                      type="warning"
                    >
                      skipped {{ summarizeCommand(scope.row).skipped }}
                    </el-tag>
                  </div>
                </template>
              </el-table-column>
              <el-table-column prop="created_by" label="发起人" width="100" />
              <el-table-column prop="created_at" label="创建时间" width="170" />
              <el-table-column prop="expire_at" label="过期时间" width="170" />
              <el-table-column prop="remark" label="备注" min-width="150" />
              <el-table-column label="操作" width="100" fixed="right">
                <template #default="scope">
                  <el-button
                    size="small"
                    :disabled="!canWrite || scope.row.status !== 0"
                    @click="cancelCommand(scope.row)"
                  >
                    撤销
                  </el-button>
                </template>
              </el-table-column>
            </el-table>
          </el-tab-pane>
        </el-tabs>
      </el-main>
    </el-container>

    <!-- 新增 / 编辑草稿 -->
    <el-dialog v-model="dialogVisible" :title="dialogTitle" width="640px">
      <el-form :model="formData" label-width="96px">
        <el-form-item label="配置项">
          <el-select
            v-model="formData.schemaKey"
            placeholder="选择配置项"
            filterable
            :disabled="isEdit"
            style="width: 100%"
            @change="handleSchemaChange"
          >
            <el-option
              v-for="item in schemaItems"
              :key="item.configKey"
              :value="item.configKey"
              :label="item.configKey"
            />
          </el-select>
        </el-form-item>
        <el-form-item
          v-if="formData.schemaKey && isPlatformSchema"
          label="平台名"
        >
          <el-input
            v-model="formData.platform"
            placeholder="如 lieren"
            :disabled="isEdit"
          />
        </el-form-item>
        <el-form-item label="维度">
          <el-select
            v-model="formData.scope_type"
            :disabled="isEdit"
            style="width: 100%"
          >
            <el-option
              v-for="item in currentScopes"
              :key="item"
              :value="item"
              :label="item"
            />
          </el-select>
        </el-form-item>
        <el-form-item v-if="formData.scope_type !== 'global'" label="维度取值">
          <el-input v-model="formData.scope_key" :disabled="isEdit" />
        </el-form-item>
        <el-form-item label="取值">
          <el-select
            v-if="currentType === 'enum'"
            v-model="formData.value"
            style="width: 100%"
          >
            <el-option
              v-for="item in currentSchema?.values || []"
              :key="item"
              :value="item"
              :label="item"
            />
          </el-select>
          <el-radio-group v-else-if="currentType === 'bool'" v-model="formData.value">
            <el-radio value="true">true</el-radio>
            <el-radio value="false">false</el-radio>
          </el-radio-group>
          <el-input-number
            v-else-if="currentType === 'int' || currentType === 'number'"
            v-model="formData.value"
            :min="currentSchema?.min"
            :max="currentSchema?.max"
            :step="currentType === 'int' ? 1 : 0.001"
            style="width: 100%"
          />
          <el-input
            v-else-if="currentType === 'string' || currentType === 'instanceId'"
            v-model="formData.value"
          />
          <el-input
            v-else
            v-model="formData.value"
            type="textarea"
            :rows="4"
            placeholder="JSON 数组 / 对象，如 [9,10]"
          />
        </el-form-item>
        <el-form-item label="说明">
          <span class="schema-desc">{{ currentSchema?.desc || "-" }}</span>
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="formData.remark" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="submitting" @click="submitDraft">
          保存草稿
        </el-button>
      </template>
    </el-dialog>

    <!-- 审计 / 版本历史 -->
    <el-dialog
      v-model="logVisible"
      :title="`变更审计 / 版本历史（配置项 ID ${logConfigId}）`"
      width="960px"
    >
      <el-table :data="logList" border stripe show-overflow-tooltip>
        <el-table-column prop="id" label="ID" width="70" />
        <el-table-column prop="action" label="动作" width="110" />
        <el-table-column prop="before_value" label="变更前" min-width="150" />
        <el-table-column prop="after_value" label="变更后" min-width="150" />
        <el-table-column prop="version" label="版本" width="80" />
        <el-table-column prop="operator" label="操作人" width="100" />
        <el-table-column prop="source" label="来源" width="100" />
        <el-table-column prop="remark" label="备注" min-width="120" />
        <el-table-column prop="operated_at" label="时间" width="170" />
      </el-table>
    </el-dialog>
  </div>
</template>

<script setup>
import { ref, reactive, computed, onMounted, onActivated, watch } from "vue";
import { useRoute } from "vue-router";
import { ElMessage, ElMessageBox } from "element-plus";
import svApi from "@/api/sv-api";
import { platTokens } from "@/store/platTokens";
import { runConfig } from "@/store/runConfig";
import {
  summarizeClearCacheCommand,
  getAckResultTagType
} from "@/common/core/clearCacheCommand";
import {
  getDeviceId,
  getInstanceId,
  getInstanceAppType
} from "@/utils/utils";

defineOptions({
  name: "runConfig"
});

const route = useRoute();

const {
  userInfo: { rule }
} = platTokens();
const runConfigStore = runConfig();

// 写权限：管理员(1) + 内部角色(2)，与服务端一致
const canWrite = computed(() => [1, 2].includes(Number(rule)));

const deviceId = getDeviceId();
const instanceId = getInstanceId();
const appType = getInstanceAppType();

const activeTab = ref("config");
const scopeTypeOptions = ref([]);
const schemaItems = ref([]);

// —— 配置项列表 ——
const searchForm = reactive({
  scope_type: "",
  scope_key: "",
  config_key: "",
  status: "",
  only_draft: false
});
const configList = ref([]);
const totalNum = ref(0);
const currentPage = ref(1);
const pageSize = ref(20);
const selectedRows = ref([]);

// —— 弹窗 ——
const dialogVisible = ref(false);
const isEdit = ref(false);
const submitting = ref(false);
const formData = reactive({
  schemaKey: "",
  platform: "",
  scope_type: "global",
  scope_key: "",
  value: "",
  remark: ""
});

// —— 实例 / 指令 / 审计 ——
const instanceData = reactive({
  serverVersion: 0,
  instanceList: [],
  conflicts: []
});
const commandForm = reactive({ app_name: "", remark: "" });
const commandList = ref([]);
const logVisible = ref(false);
const logConfigId = ref(0);
const logList = ref([]);

const lastPullText = computed(() =>
  runConfigStore.lastPullAt
    ? new Date(runConfigStore.lastPullAt).toLocaleString()
    : "未拉取"
);
const conflictText = computed(() =>
  runConfigStore.conflicts
    .map(item => `${item.appType}@${item.deviceId}/${item.instanceId}`)
    .join("、")
);
const rejectedText = computed(() =>
  runConfigStore.rejected.map(item => item.configKey).join("、")
);
const publishableRows = computed(() =>
  selectedRows.value.filter(row => row.draft_value !== null)
);

// —— schema 辅助 ——
const currentSchema = computed(() =>
  schemaItems.value.find(item => item.configKey === formData.schemaKey)
);
const isPlatformSchema = computed(
  () => currentSchema.value?.platform === "<plat>"
);
const currentType = computed(() => currentSchema.value?.type || "string");
const currentScopes = computed(() => currentSchema.value?.scopes || ["global"]);
const dialogTitle = computed(() => (isEdit.value ? "编辑草稿" : "新增配置项"));

const describeKey = configKey => {
  const exact = schemaItems.value.find(item => item.configKey === configKey);
  if (exact) return exact.desc || "";
  const matched = /^platform\.([a-z0-9_]{1,32})\.([A-Za-z]+)$/.exec(configKey);
  if (!matched) return "";
  const template = schemaItems.value.find(
    item => item.configKey === `platform.<plat>.${matched[2]}`
  );
  return template?.desc || "";
};

const statusText = status =>
  ({ 1: "启用", 0: "停用", 3: "已删除" })[status] ?? String(status);
const statusTagType = status =>
  ({ 1: "success", 0: "info", 3: "danger" })[status] ?? "info";
const summarizeCommand = row => summarizeClearCacheCommand(row);
const commandStatusText = row => summarizeClearCacheCommand(row).statusText;
const commandStatusTagType = row => summarizeClearCacheCommand(row).tagType;

// —— 数据加载 ——
const loadSchema = async () => {
  try {
    const res = await svApi.queryRunConfigSchema();
    schemaItems.value = res?.data?.items || [];
    scopeTypeOptions.value = res?.data?.scopeTypes || [];
  } catch (error) {
    console.warn("查询运行配置白名单失败", error);
  }
};

const loadConfigs = async () => {
  try {
    const params = {
      page_num: currentPage.value,
      page_size: pageSize.value
    };
    if (searchForm.scope_type) params.scope_type = searchForm.scope_type;
    if (searchForm.scope_key) params.scope_key = searchForm.scope_key;
    if (searchForm.config_key) params.config_key = searchForm.config_key;
    if (searchForm.status !== "" && searchForm.status !== null) {
      params.status = searchForm.status;
    }
    if (searchForm.only_draft) params.only_draft = 1;
    const res = await svApi.queryRunConfigList(params);
    configList.value = res?.data?.configList || [];
    totalNum.value = res?.data?.totalNum || 0;
  } catch (error) {
    console.warn("查询运行配置列表失败", error);
  }
};

const loadInstances = async () => {
  try {
    const res = await svApi.queryRunConfigInstances();
    instanceData.serverVersion = res?.data?.serverVersion || 0;
    instanceData.instanceList = res?.data?.instanceList || [];
    instanceData.conflicts = res?.data?.conflicts || [];
  } catch (error) {
    console.warn("查询实例生效状态失败", error);
  }
};

const loadCommands = async () => {
  try {
    const res = await svApi.queryRunCommands({ page_num: 1, page_size: 50 });
    commandList.value = res?.data?.commandList || [];
  } catch (error) {
    console.warn("查询指令列表失败", error);
  }
};

const loadLogs = async configId => {
  try {
    const res = await svApi.queryRunConfigLogs({
      config_id: configId,
      page_num: 1,
      page_size: 100
    });
    logList.value = res?.data?.logList || [];
  } catch (error) {
    console.warn("查询运行配置审计失败", error);
  }
};

const resetSearch = () => {
  searchForm.scope_type = "";
  searchForm.scope_key = "";
  searchForm.config_key = "";
  searchForm.status = "";
  searchForm.only_draft = false;
  currentPage.value = 1;
  loadConfigs();
};

const handleSizeChange = val => {
  pageSize.value = val;
  currentPage.value = 1;
  loadConfigs();
};

const handleCurrentChange = val => {
  currentPage.value = val;
  loadConfigs();
};

const handleSelectionChange = rows => {
  selectedRows.value = rows;
};

const handleTabChange = name => {
  if (name === "instance") loadInstances();
  if (name === "command") loadCommands();
};

const pullNow = () => {
  runConfigStore.pull();
};

// —— 草稿 ——
const openCreateDialog = () => {
  isEdit.value = false;
  formData.schemaKey = "";
  formData.platform = "";
  formData.scope_type = "global";
  formData.scope_key = "";
  formData.value = "";
  formData.remark = "";
  dialogVisible.value = true;
};

const openEditDialog = row => {
  isEdit.value = true;
  const platformMatched = /^platform\.([a-z0-9_]{1,32})\.([A-Za-z]+)$/.exec(
    row.config_key
  );
  formData.schemaKey = platformMatched
    ? `platform.<plat>.${platformMatched[2]}`
    : row.config_key;
  formData.platform = platformMatched ? platformMatched[1] : "";
  formData.scope_type = row.scope_type;
  formData.scope_key = row.scope_key;
  formData.value = row.draft_value ?? row.config_value ?? "";
  formData.remark = row.remark || "";
  dialogVisible.value = true;
};

const handleSchemaChange = () => {
  const schema = currentSchema.value;
  formData.scope_type = schema?.scopes?.[0] || "global";
  formData.scope_key = "";
  formData.value =
    schema?.type === "enum" ? schema.values?.[0] || "" : schema?.def || "";
};

const resolveConfigKey = () => {
  if (isPlatformSchema.value) {
    return `platform.${String(formData.platform || "").trim()}.${
      currentSchema.value.configKey.split(".").pop()
    }`;
  }
  return formData.schemaKey;
};

const submitDraft = async () => {
  const configKey = resolveConfigKey();
  if (!configKey || configKey.includes("<plat>")) {
    ElMessage.error("请选择配置项并填写平台名");
    return;
  }
  submitting.value = true;
  try {
    await svApi.saveRunConfigDraft({
      scope_type: formData.scope_type,
      scope_key: formData.scope_type === "global" ? "" : formData.scope_key,
      config_key: configKey,
      draft_value: formData.value,
      remark: formData.remark
    });
    ElMessage.success("草稿已保存（未发布，客户端不会生效）");
    dialogVisible.value = false;
    loadConfigs();
  } catch (error) {
    console.warn("保存草稿失败", error);
  } finally {
    submitting.value = false;
  }
};

const discardRow = row => {
  ElMessageBox.confirm("丢弃后草稿不可恢复，确认丢弃？", "提示", {
    type: "warning"
  })
    .then(async () => {
      try {
        await svApi.discardRunConfigDraft({ id: row.id });
        ElMessage.success("草稿已丢弃");
        loadConfigs();
      } catch (error) {
        console.warn("丢弃草稿失败", error);
      }
    })
    .catch(() => {});
};

// —— 发布 / 回滚 ——
const publishItems = async items => {
  try {
    const res = await svApi.publishRunConfig({ items });
    ElMessage.success(`发布成功，版本 ${res?.data?.version}`);
    loadConfigs();
    loadInstances();
    runConfigStore.pull();
  } catch (error) {
    console.warn("发布失败", error);
  }
};

const publishRow = row => {
  ElMessageBox.confirm(
    `确认发布 ${row.config_key}（${row.scope_type}${
      row.scope_key ? "/" + row.scope_key : ""
    }）？发布后所有实例将在下一次拉取时生效。`,
    "提示",
    { type: "warning" }
  )
    .then(() =>
      publishItems([
        {
          scope_type: row.scope_type,
          scope_key: row.scope_key,
          config_key: row.config_key
        }
      ])
    )
    .catch(() => {});
};

const batchPublish = () => {
  const rows = publishableRows.value;
  if (!rows.length) return;
  ElMessageBox.confirm(
    `确认发布选中的 ${rows.length} 条草稿？任一项非法将整批拒绝。`,
    "提示",
    { type: "warning" }
  )
    .then(() =>
      publishItems(
        rows.map(row => ({
          scope_type: row.scope_type,
          scope_key: row.scope_key,
          config_key: row.config_key
        }))
      )
    )
    .catch(() => {});
};

const rollbackRow = row => {
  ElMessageBox.confirm(
    `确认把 ${row.config_key} 回滚到上一版？回滚会生成新版本并写审计。`,
    "提示",
    { type: "warning" }
  )
    .then(async () => {
      try {
        const res = await svApi.rollbackRunConfig({ id: row.id, steps: 1 });
        ElMessage.success(`已回滚，版本 ${res?.data?.version}`);
        loadConfigs();
        loadInstances();
        runConfigStore.pull();
      } catch (error) {
        console.warn("回滚失败", error);
      }
    })
    .catch(() => {});
};

// —— 指令 ——
const createClearCacheCommand = async () => {
  const appName = String(commandForm.app_name || "").trim();
  if (!appName) {
    ElMessage.error("请填写 app_name");
    return;
  }
  try {
    await svApi.clearMemberPriceCacheByCommand({
      app_name: appName,
      remark: commandForm.remark
    });
    ElMessage.success("清缓存指令已下发（广播到所有实例/两台机器）");
    commandForm.remark = "";
    loadCommands();
  } catch (error) {
    console.warn("下发清缓存指令失败", error);
  }
};

const cancelCommand = row => {
  ElMessageBox.confirm("撤销后未执行的实例不再收到该指令，确认撤销？", "提示", {
    type: "warning"
  })
    .then(async () => {
      try {
        await svApi.cancelRunCommand({ id: row.id });
        ElMessage.success("指令已撤销");
        loadCommands();
      } catch (error) {
        console.warn("撤销指令失败", error);
      }
    })
    .catch(() => {});
};

const openLogs = async row => {
  logConfigId.value = row.id;
  logVisible.value = true;
  await loadLogs(row.id);
};

const applyRouteQuery = () => {
  const tab = String(route?.query?.tab || "").trim();
  const appName = String(route?.query?.app_name || "").trim();
  if (appName) {
    commandForm.app_name = appName;
  }
  if (["config", "instance", "command"].includes(tab)) {
    activeTab.value = tab;
    if (tab === "command") loadCommands();
    if (tab === "instance") loadInstances();
  }
};

watch(
  () => [route?.query?.tab, route?.query?.app_name],
  () => {
    applyRouteQuery();
  }
);

onMounted(async () => {
  await loadSchema();
  await loadConfigs();
  applyRouteQuery();
});

onActivated(() => {
  applyRouteQuery();
});
</script>

<style scoped>
.instance-card {
  margin-bottom: 12px;
}
.instance-card__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 16px;
  font-size: 13px;
}
.schema-desc {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.command-tip {
  margin-bottom: 12px;
}
.ack-summary {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: center;
  gap: 4px;
}
</style>
