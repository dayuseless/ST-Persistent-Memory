/**
 * 测试套件: packaging —— 打包 / CRC / 版本一致性 / 模块架构依赖守卫
 * 被测模块: scripts/pack-zip.mjs + manifest/package + 全仓模块拓扑
 * 覆盖用例: 4 项 —— T71, T140, T143, T209
 *
 * 说明: 用例尾部的数字是原矩阵中的执行序号，runner 按该序号全局升序执行，
 * 以保证拆分前后执行序列完全一致（用例之间共享宿主 mock 与状态缓存，
 * 该序列即原本验证通过的序列，禁止在未验证隔离性前重排）。
 */

import { test, testAsync, useSuite } from '../harness.mjs';

import { default as assert } from 'assert';
import { default as fs } from 'fs';
import { default as path } from 'path';
import { default as os } from 'os';
import { fileURLToPath } from 'url';
import { buildStandardZip, calculateCrc32, calculateZipLayout, MAX_CLASSIC_ZIP_ENTRIES, MAX_CLASSIC_ZIP_SIZE, scanEntries } from '../../scripts/pack-zip.mjs';
import { EXTENSION_VERSION } from '../../src/config.js';
import * as stateMod from '../../src/state.js';
import * as storeMod from '../../src/store.js';
import * as settingsMod from '../../src/settings.js';
import * as memoryOpsMod from '../../src/memory-ops.js';
import * as normalizersMod from '../../src/normalizers.js';
import * as lorebookMod from '../../src/lorebook.js';
import * as sceneMod from '../../src/scene.js';
import * as digestSharedMod from '../../src/digest-shared.js';
import * as extractorMod from '../../src/extractor.js';
import * as apiMod from '../../src/api.js';
import * as modalMod from '../../src/ui/modal.js';
import * as modalLoreMod from '../../src/ui/modal-lore.js';
import * as modalSettingsMod from '../../src/ui/modal-settings.js';
import * as modalInspectorMod from '../../src/ui/modal-inspector.js';
import * as modalLineageMod from '../../src/ui/modal-lineage.js';
import * as uiMod from '../../src/ui.js';
import * as panelDiagMod from '../../src/ui/panel-diagnostics.js';
import * as semanticMod from '../../src/semantic.js';
import * as vectorMod from '../../src/vector.js';
import * as embeddingClientMod from '../../src/embedding-client.js';
import * as retrievalMod from '../../src/retrieval.js';
import * as injectorMod from '../../src/injector.js';
import * as injectorFormatMod from '../../src/injector-format.js';
import * as aclMod from '../../src/acl.js';
import * as aclParticipantsMod from '../../src/acl-participants.js';
import * as aclIngressMod from '../../src/acl-ingress.js';
import * as aclEgressMod from '../../src/acl-egress.js';
import * as memoryMatchMod from '../../src/memory-match.js';
import * as memoryLifecycleMod from '../../src/memory-lifecycle.js';
import * as traceMod from '../../src/trace.js';
import * as modalTraceMod from '../../src/ui/modal-trace.js';

useSuite('packaging');

test('T71: 全工程版本标识严格一致性核验 (manifest, config, package, index 与各模块头部统一为 0.2.2)', () => {
    const currentFile = fileURLToPath(import.meta.url);
    const rootDir = path.resolve(path.dirname(currentFile), '../../');

    // 1. manifest.json
    const manifestPath = path.join(rootDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.strictEqual(manifest.version, '0.2.2', 'manifest.json 版本号应为 0.2.2');

    // 2. src/config.js
    assert.strictEqual(EXTENSION_VERSION, '0.2.2', 'config.js EXTENSION_VERSION 应为 0.2.2');

    // 3. package.json
    const pkgPath = path.join(rootDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    assert.strictEqual(pkg.version, '0.2.2', 'package.json 版本号应为 0.2.2');

    // 4. index.js
    const indexPath = path.join(rootDir, 'index.js');
    const indexContent = fs.readFileSync(indexPath, 'utf8');
    assert.ok(indexContent.includes('v0.2.2'), 'index.js 头部必须标注 v0.2.2');
    assert.ok(!indexContent.includes('v0.2.1') && !indexContent.includes('v0.2.0') && !indexContent.includes('v0.1.60') && !indexContent.includes('v0.1.49'), 'index.js 严禁残留旧版本 v0.2.1 / v0.2.0 / v0.1.60 / v0.1.49 版本头');

    // 5. 各核心模块头部注释版本检查 (40 个核心模块 + 15 个 UI 子模块 = 55 个模块)
    const checkModules = [
        'src/session.js',
        'src/normalizers.js',
        'src/digest-window.js',
        'src/digest-shared.js',
        'src/chapter-coop.js',
        'src/chapter-observer.js',
        'src/event-projection.js',
        'src/acl.js',
        'src/acl-participants.js',
        'src/acl-ingress.js',
        'src/acl-egress.js',
        'src/api.js',
        'src/apply.js',
        'src/consolidator.js',
        'src/backlog.js',
        'src/commands.js',
        'src/lorebook.js',
        'src/scene.js',
        'src/sdk.js',
        'src/migration.js',
        'src/store.js',
        'src/settings.js',
        'src/memory-ops.js',
        'src/memory-match.js',
        'src/memory-lifecycle.js',
        'src/state.js',
        'src/extractor.js',
        'src/parser.js',
        'src/schema.js',
        'src/prompt.js',
        'src/injector.js',
        'src/injector-format.js',
        'src/injector-select.js',
        'src/semantic.js',
        'src/vector.js',
        'src/embedding-client.js',
        'src/retrieval.js',
        'src/trace.js',
        'src/channel-status.js',
        'src/ui.js',
        'src/ui/common.js',
        'src/ui/cards.js',
        'src/ui/modal.js',
        'src/ui/modal-lore.js',
        'src/ui/modal-settings.js',
        'src/ui/modal-inspector.js',
        'src/ui/modal-lineage.js',
        'src/ui/modal-trace.js',
        'src/ui/panel-diagnostics.js',
        'src/ui/panel-memories.js',
        'src/ui/panel-scene.js',
        'src/ui/panel-settings.js',
        'src/ui/bubble.js',
        'src/ui/drawer.js',
        'src/ui/statusbar.js'
    ];

    for (const relPath of checkModules) {
        const filePath = path.join(rootDir, relPath);
        const content = fs.readFileSync(filePath, 'utf8');
        const first10Lines = content.split('\n').slice(0, 10).join('\n');
        assert.ok(
            first10Lines.includes('v0.2.2') || first10Lines.includes('0.2.2'),
            `${relPath} 头部注释必须包含 0.2.2 版本标识`
        );
        assert.ok(
            !first10Lines.includes('0.2.1') && !first10Lines.includes('v0.2.1') && !first10Lines.includes('0.2.0') && !first10Lines.includes('v0.2.0') && !first10Lines.includes('0.1.60') && !first10Lines.includes('v0.1.60') && !first10Lines.includes('0.1.49') && !first10Lines.includes('v0.1.49'),
            `${relPath} 头部注释严禁残留旧版本 0.2.1 / 0.2.0 / 0.1.60 / 0.1.49`
        );
    }
}, 71);

test('T140: 纯 JS CRC-32 回退查表算法与 zlib.crc32 完全全等，验证失败必须阻断 (P2-04)', () => {
    // 1. 多种典型 Buffer 深度比对 calculateCrc32(buf, true) (纯 JS) 与 calculateCrc32(buf, false) (zlib.crc32)
    const testCases = [
        Buffer.alloc(0),
        Buffer.from('Hello, SillyTavern Persistent Memory!'),
        Buffer.from('持续记忆系统跨平台规范化打包归档与工业级解包验证矩阵测试'),
        Buffer.from([0x00, 0xFF, 0x50, 0x4B, 0x03, 0x04, 0x12, 0x34, 0x56, 0x78]),
        Buffer.from('Lorem ipsum dolor sit amet, consectetur adipiscing elit.'.repeat(20))
    ];

    for (const buf of testCases) {
        const zlibVal = calculateCrc32(buf, false);
        const fallbackVal = calculateCrc32(buf, true);
        assert.strictEqual(typeof fallbackVal, 'number', 'CRC32 结果必须为数字');
        assert.strictEqual(fallbackVal >= 0 && fallbackVal <= 0xFFFFFFFF, true, 'CRC32 结果必须在 32 位无符号整数区间');
        assert.strictEqual(fallbackVal, zlibVal, `纯 JS CRC32 查表算法必须与 zlib.crc32 精确全等 (长度: ${buf.length})`);
    }

    // 2. 验证标准经典 ASCII 向量
    const standardVector = Buffer.from('123456789');
    // '123456789' 的标准 CRC-32 校验和为 0xCBF43926 (3421780262)
    assert.strictEqual(calculateCrc32(standardVector, true), 3421780262, '标准测试向量 123456789 的 CRC-32 必须为 0xCBF43926');
    assert.strictEqual(calculateCrc32(standardVector, false), 3421780262, 'zlib 标准向量测试必须为 0xCBF43926');

    // 3. 经典 ZIP 容量上限保护与符号链接拒绝 (P2 修复)
    assert.throws(() => {
        const fakeEntries = new Array(65536).fill({ name: 'test.txt', isDir: false, data: Buffer.alloc(1) });
        buildStandardZip(fakeEntries);
    }, /超出经典 ZIP 格式上限/, '超出 65535 个文件上限时必须主动拒绝');

    assert.throws(() => {
        buildStandardZip('invalid_entries');
    }, /entries 必须为数组/);
}, 140);

test('T143: ZIP 打包器极端容量防御与符号链接过滤测试 (P2 闭环)', () => {
    // 1. 验证文件名长度超出 16 位上限 (65535 字节) 时主动拒绝抛错
    assert.throws(() => {
        const longName = 'x'.repeat(65536);
        buildStandardZip([{ name: longName, isDir: false, data: Buffer.alloc(1) }]);
    }, /超出经典 ZIP 16 位上限/, '文件名长度大于 0xFFFF 必须明确抛出描述性异常');

    // 2. 验证条目总数达到或超出 65535 时主动拒绝抛错 (防 0xFFFF 哨兵值溢出)
    assert.throws(() => {
        const fakeEntries = new Array(MAX_CLASSIC_ZIP_ENTRIES).fill({ name: 'test.txt', isDir: false, data: Buffer.alloc(0) });
        buildStandardZip(fakeEntries);
    }, /达到或超出经典 ZIP 格式上限/, '条目总数达到 65535 时必须拒绝生成损坏归档');

    // 3. 验证单文件原始容量与压缩后容量超过 4 GiB 主动拒绝
    assert.throws(() => {
        const hugeData = { length: MAX_CLASSIC_ZIP_SIZE + 10 };
        buildStandardZip([{ name: 'overflow.bin', isDir: false, data: hugeData }]);
    }, /超出经典 ZIP 4 GiB 上限/, '超过 4 GiB 数据必须阻断');

    // 4. 验证 calculateZipLayout 支持 Dry-Run 模拟超大规模容量测试：
    // 4.1 模拟累计局部头偏移量溢出 (offset >= 4 GiB)
    assert.throws(() => {
        calculateZipLayout([
            { name: 'part1.bin', simulatedDataSize: 0x80000000, simulatedCompSize: 0x80000000 },
            { name: 'part2.bin', simulatedDataSize: 0x80000000, simulatedCompSize: 0x80000000 }
        ], { dryRun: true });
    }, /超出经典 ZIP 4 GiB 上限/, '累计偏移量达到或超过 4 GiB 必须被 calculateZipLayout 拦截');

    // 4.2 验证合法小规模 Dry-Run 布局计算准确无误
    const dryLayout = calculateZipLayout([
        { name: 'a.txt', simulatedDataSize: 100, simulatedCompSize: 50 },
        { name: 'b.txt', simulatedDataSize: 200, simulatedCompSize: 120 }
    ], { dryRun: true });
    assert.strictEqual(dryLayout.count, 2, '干运行条目数应为 2');
    assert.ok(dryLayout.cdStart > 0, '中央目录偏移量计算有效');
    assert.ok(dryLayout.totalZipSize > dryLayout.cdStart, '总 ZIP 尺寸必须大于中央目录起始偏移');

    // 5. 验证 scanEntries 针对符号链接安全跳过 (防目录逃逸)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-symlink-test-'));
    try {
        const normalFile = path.join(tmpDir, 'normal.txt');
        fs.writeFileSync(normalFile, 'hello', 'utf8');

        const subDir = path.join(tmpDir, 'subdir');
        fs.mkdirSync(subDir);
        fs.writeFileSync(path.join(subDir, 'inner.txt'), 'world', 'utf8');

        // 尝试创建符号链接或目录联接 (Junction 在 Windows 下无需管理员权限)
        const linkPath = path.join(tmpDir, 'symlink_test');
        let symlinkCreated = false;
        try {
            fs.symlinkSync(subDir, linkPath, 'junction');
            symlinkCreated = true;
        } catch (linkErr) {
            try {
                fs.symlinkSync(normalFile, linkPath, 'file');
                symlinkCreated = true;
            } catch {}
        }

        const scanned = scanEntries(tmpDir, 'test-root');
        const scannedNames = scanned.map(e => e.name);

        // 验证常规文件正常被扫描
        assert.ok(scannedNames.includes('test-root/normal.txt'), '正常文件必须被扫描到');
        assert.ok(scannedNames.includes('test-root/subdir/inner.txt'), '子目录正常文件必须被扫描到');

        if (symlinkCreated) {
            // 验证符号链接被明确跳过，不包含在扫描结果中
            const hasLink = scannedNames.some(n => n.includes('symlink_test'));
            assert.strictEqual(hasLink, false, '符号链接必须被 scanEntries 彻底跳过，杜绝外部越界引用');
        }
    } finally {
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
    }
}, 143);

test('T209: 运行时模块零循环依赖守卫与 Phase 2 解耦同源重导出契约验证', () => {
    const currentFile = fileURLToPath(import.meta.url);
    const rootDir = path.resolve(path.dirname(currentFile), '../../');

    // 1. 静态扫描 index.js 与 src/**/*.js 依赖图，断言绝对无环 (DAG)
    const jsFiles = [path.join(rootDir, 'index.js')];
    function walkSrc(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walkSrc(full);
            else if (entry.name.endsWith('.js')) jsFiles.push(full);
        }
    }
    walkSrc(path.join(rootDir, 'src'));

    const adj = new Map();
    const importRe = /^(?:import(?:\s+[\s\S]*?\s+from)?|export\s+\{[\s\S]*?\}\s+from)\s*['"]([^'"]+)['"]/gm;
    for (const filePath of jsFiles) {
        const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
        const baseDir = path.posix.dirname(rel);
        const content = fs.readFileSync(filePath, 'utf8');
        const deps = [];
        for (const m of content.matchAll(importRe)) {
            if (m[1].startsWith('.')) {
                deps.push(path.posix.normalize(path.posix.join(baseDir, m[1])));
            }
        }
        adj.set(rel, [...new Set(deps)]);
    }

    const cycles = [];
    const visiting = new Set();
    const visited = new Set();
    function dfs(u, stack) {
        visiting.add(u);
        stack.push(u);
        for (const v of (adj.get(u) || [])) {
            if (visiting.has(v)) {
                cycles.push(stack.slice(stack.indexOf(v)).concat(v).join(' -> '));
            } else if (!visited.has(v)) {
                dfs(v, stack);
            }
        }
        stack.pop();
        visiting.delete(u);
        visited.add(u);
    }
    for (const node of adj.keys()) {
        if (!visited.has(node)) dfs(node, []);
    }
    assert.deepStrictEqual(cycles, [], `检测到运行时模块循环依赖: ${cycles.join('; ')}`);

    // 2. 验证 Phase 2 拆分模块对外兼容门面 100% 物理同源重导出
    for (const sym of ['getState', 'batchUpdate', 'loadCurrentState', 'clearStateCache', 'onStateChange', 'markContentDirty', 'saveCurrentState', 'getStateSnapshot', 'getCurrentChatId']) {
        assert.strictEqual(stateMod[sym], storeMod[sym], `state.js 必须同源重导出 store.js 的 ${sym}`);
    }
    for (const sym of ['getSettings', 'updateSettings', 'saveSettingsImmediately']) {
        assert.strictEqual(stateMod[sym], settingsMod[sym], `state.js 必须同源重导出 settings.js 的 ${sym}`);
    }
    for (const sym of ['addMemory', 'updateMemory', 'deleteMemory', 'purgeArchivedMemories', 'findDormantResurrectCandidate', 'applyInactivitySleep', 'getMemoryLineage', 'reindexAllMemories', 'exportMemoryData', 'importMemoryData', 'setMemoryLifecycle', 'cycleMemoryStatus', 'cycleMemoryType']) {
        assert.strictEqual(stateMod[sym], memoryOpsMod[sym], `state.js 必须同源重导出 memory-ops.js 的 ${sym}`);
    }
    assert.strictEqual(lorebookMod.sanitizeLorebookRef, normalizersMod.sanitizeLorebookRef, 'lorebook.js 必须同源重导出 normalizers.js 的 sanitizeLorebookRef');
    assert.strictEqual(stateMod.sanitizeLorebookRef, normalizersMod.sanitizeLorebookRef, 'state.js 必须同源重导出 normalizers.js 的 sanitizeLorebookRef');
    assert.strictEqual(sceneMod.normalizeSceneState, normalizersMod.normalizeSceneState, 'scene.js 必须同源重导出 normalizers.js 的 normalizeSceneState');
    assert.strictEqual(sceneMod.normalizeSceneHistory, normalizersMod.normalizeSceneHistory, 'scene.js 必须同源重导出 normalizers.js 的 normalizeSceneHistory');
    for (const sym of ['getChatTurnCount', 'getChatIdentifier', 'isDigestRunningFor']) {
        assert.strictEqual(extractorMod[sym], digestSharedMod[sym], `extractor.js 必须同源重导出 digest-shared.js 的 ${sym}`);
    }

    // 3. 验证 Phase 1 UI/Modal 拆分模块对外兼容门面 100% 物理同源重导出
    assert.strictEqual(modalMod.showSyncLoreModal, modalLoreMod.showSyncLoreModal, 'modal.js 必须同源重导出 modal-lore.js 的 showSyncLoreModal');
    assert.strictEqual(modalMod.showPromoteLoreModal, modalLoreMod.showPromoteLoreModal, 'modal.js 必须同源重导出 modal-lore.js 的 showPromoteLoreModal');
    assert.strictEqual(modalMod.showAdvancedSettingsModal, modalSettingsMod.showAdvancedSettingsModal, 'modal.js 必须同源重导出 modal-settings.js 的 showAdvancedSettingsModal');
    assert.strictEqual(modalMod.showInjectionInspectorModal, modalInspectorMod.showInjectionInspectorModal, 'modal.js 必须同源重导出 modal-inspector.js 的 showInjectionInspectorModal');
    assert.strictEqual(modalMod.showMemoryLineageModal, modalLineageMod.showMemoryLineageModal, 'modal.js 必须同源重导出 modal-lineage.js 的 showMemoryLineageModal');
    assert.strictEqual(modalMod.showHistoricalSliceModal, modalLineageMod.showHistoricalSliceModal, 'modal.js 必须同源重导出 modal-lineage.js 的 showHistoricalSliceModal');
    assert.strictEqual(uiMod.renderAdmissionDiagnostics, panelDiagMod.renderAdmissionDiagnostics, 'ui.js 必须同源重导出 panel-diagnostics.js 的 renderAdmissionDiagnostics');

    // 4. 验证 Phase 3 语义检索与注入引擎拆分模块对外兼容门面 100% 物理同源重导出
    for (const sym of ['LOCAL_VECTOR_DIM', 'hashString', 'cosineSimilarity', 'generateLocalEmbedding', 'getMemoryEmbeddingText', 'computeMemoryEmbeddingHash', 'isEmbeddingDirty', 'syncEnsureLocalEmbedding', 'embeddingModelKey', 'tokenizeCjkBigram', 'calculateBigramLexicalScore', 'getLocalFallbackVector']) {
        assert.strictEqual(semanticMod[sym], vectorMod[sym], `semantic.js 必须同源重导出 vector.js 的 ${sym}`);
    }
    for (const sym of ['EMBEDDING_TIMEOUT_MS', 'DEFAULT_EMBEDDING_MAX_RETRIES', 'DEFAULT_EMBEDDING_INITIAL_DELAY_MS', 'DEFAULT_EMBEDDING_MAX_DELAY_MS', 'DEFAULT_BATCH_THROTTLE_MS', 'fetchApiEmbedding', 'testEmbeddingApiConnection', 'fetchQueryEmbedding', 'reindexMemories']) {
        assert.strictEqual(semanticMod[sym], embeddingClientMod[sym], `semantic.js 必须同源重导出 embedding-client.js 的 ${sym}`);
    }
    for (const sym of ['buildQueryContext', 'calculateHybridMemoryScore', 'calculateRawLexicalScore', 'calculateRawSemanticScore', 'reciprocalRankFusion', 'rankCandidatesWithRRF']) {
        assert.strictEqual(semanticMod[sym], retrievalMod[sym], `semantic.js 必须同源重导出 retrieval.js 的 ${sym}`);
    }
    for (const sym of ['escapeXmlText', 'escapeXmlAttr', 'MEMORY_DATA_NOTICE', 'SYNC_PROTOCOL_TEXT', 'PROMPT_HEADER', 'PROMPT_DIVIDER', 'MEMORY_SECTION_HEADER', 'COMPACT_SYNC_PROTOCOL_TEXT', 'getTemplateEnvelope', 'estimateTokens', 'getMemoryPrefix', 'formatMemoryLine', 'assembleSceneLines']) {
        assert.strictEqual(injectorMod[sym], injectorFormatMod[sym], `injector.js 必须同源重导出 injector-format.js 的 ${sym}`);
    }

    // 5. 验证 Phase 4 ACL 与记忆 CRUD 拆分模块对外兼容门面 100% 物理同源重导出
    for (const sym of ['getContextParticipants', 'resolveCanonicalParticipant']) {
        assert.strictEqual(aclMod[sym], aclParticipantsMod[sym], `acl.js 必须同源重导出 acl-participants.js 的 ${sym}`);
    }
    for (const sym of ['normalizeWitness', 'validateMemoryAcl', 'normalizeAndValidateMemory', 'checkAclEscalation', 'recordAclAudit']) {
        assert.strictEqual(aclMod[sym], aclIngressMod[sym], `acl.js 必须同源重导出 acl-ingress.js 的 ${sym}`);
    }
    assert.strictEqual(aclMod.canRecipientAccessMemory, aclEgressMod.canRecipientAccessMemory, 'acl.js 必须同源重导出 acl-egress.js 的 canRecipientAccessMemory');
    for (const sym of ['getContextParticipants', 'validateMemoryAcl', 'normalizeAndValidateMemory', 'checkAclEscalation', 'recordAclAudit', 'canRecipientAccessMemory']) {
        assert.strictEqual(stateMod[sym], aclMod[sym], `state.js 必须同源重导出 acl.js 的 ${sym}`);
    }
    assert.strictEqual(memoryOpsMod.findDormantResurrectCandidate, memoryMatchMod.findDormantResurrectCandidate, 'memory-ops.js 必须同源重导出 memory-match.js 的 findDormantResurrectCandidate');
    for (const sym of ['exportMemoryData', 'importMemoryData', 'purgeArchivedMemories', 'applyInactivitySleep', 'getMemoryLineage', 'reindexAllMemories']) {
        assert.strictEqual(memoryOpsMod[sym], memoryLifecycleMod[sym], `memory-ops.js 必须同源重导出 memory-lifecycle.js 的 ${sym}`);
    }

    // 6. 验证生成痕迹图谱模块重导出同源性契约
    assert.strictEqual(modalMod.showGenerationTraceModal, modalTraceMod.showGenerationTraceModal, 'modal.js 必须同源重导出 modal-trace.js 的 showGenerationTraceModal');
    assert.strictEqual(uiMod.showGenerationTraceModal, modalTraceMod.showGenerationTraceModal, 'ui.js 必须同源重导出 modal-trace.js 的 showGenerationTraceModal');
    assert.strictEqual(traceMod.normalizeGenerationTraces, normalizersMod.normalizeGenerationTraces, 'trace.js 必须同源重导出 normalizers.js 的 normalizeGenerationTraces');
    assert.strictEqual(traceMod.MAX_GENERATION_TRACES, normalizersMod.MAX_GENERATION_TRACES, 'trace.js 必须同源重导出 normalizers.js 的 MAX_GENERATION_TRACES');

    // 7. 验证通道可观测性与双轨诊断重导出同源性契约
    assert.strictEqual(semanticMod.getLastEmbeddingExecutionInfo, embeddingClientMod.getLastEmbeddingExecutionInfo, 'semantic.js 必须同源重导出 embedding-client.js 的 getLastEmbeddingExecutionInfo');
    assert.strictEqual(semanticMod.resetLastEmbeddingExecutionInfo, embeddingClientMod.resetLastEmbeddingExecutionInfo, 'semantic.js 必须同源重导出 embedding-client.js 的 resetLastEmbeddingExecutionInfo');
    assert.strictEqual(extractorMod.testTavernNativeConnection, apiMod.testTavernNativeConnection, 'extractor.js 必须同源重导出 api.js 的 testTavernNativeConnection');
    assert.strictEqual(extractorMod.runDualTrackDiagnostics, apiMod.runDualTrackDiagnostics, 'extractor.js 必须同源重导出 api.js 的 runDualTrackDiagnostics');
    assert.strictEqual(uiMod.renderChannelStatusBanner, panelDiagMod.renderChannelStatusBanner, 'ui.js 必须同源重导出 panel-diagnostics.js 的 renderChannelStatusBanner');
}, 209);
