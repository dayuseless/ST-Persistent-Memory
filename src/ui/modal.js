/**
 * ST-Persistent-Memory - 模态对话框交互服务兼容门面 (Modals & Dialogs Facade, v0.1.60)
 * 职责已按对话框领域拆分为：
 * - src/ui/modal-lore.js: 世界书同步与升格弹窗
 * - src/ui/modal-settings.js: 详细与高级参数设置弹窗
 * - src/ui/modal-inspector.js: 即时注入透视镜弹窗
 * - src/ui/modal-lineage.js: 记忆演化血缘与历史切片弹窗
 * - src/ui/modal-trace.js: 生成痕迹追踪图谱弹窗
 *
 * 本模块保留全部历史公开导出，确保既有调用方与测试契约 100% 同源透明兼容。
 */

export { showSyncLoreModal, showPromoteLoreModal } from './modal-lore.js';
export { showAdvancedSettingsModal } from './modal-settings.js';
export { showInjectionInspectorModal } from './modal-inspector.js';
export { showMemoryLineageModal, showHistoricalSliceModal } from './modal-lineage.js';
export { showGenerationTraceModal } from './modal-trace.js';
