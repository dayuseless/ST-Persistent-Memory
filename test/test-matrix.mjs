/**
 * ST-Persistent-Memory 自动化测试入口
 *
 * 结构：
 *   test/harness.mjs      宿主 mock + 用例注册表 + 执行器
 *   test/suites/*.mjs     按源码模块划分的测试套件
 *   test/test-matrix.mjs  本文件：按全局序号串起全部套件
 *
 * 用法：
 *   node test/test-matrix.mjs               全量（默认，当前 224 项，以末行统计为准）
 *   node test/test-matrix.mjs --suite acl   只跑某个套件（诊断用，非隔离保证）
 *   node test/test-matrix.mjs --list        列出套件与用例归属
 */

import './harness.mjs';

import './suites/01-state-core.mjs';
import './suites/02-migration-io.mjs';
import './suites/03-acl-pov.mjs';
import './suites/04-injector-budget.mjs';
import './suites/05-semantic-retrieval.mjs';
import './suites/06-extraction-pipeline.mjs';
import './suites/07-scene-timemachine.mjs';
import './suites/08-worldbook.mjs';
import './suites/09-parser-schema.mjs';
import './suites/10-api-network.mjs';
import './suites/11-ui-commands.mjs';
import './suites/12-sdk-contract.mjs';
import './suites/13-packaging-integrity.mjs';
import './suites/14-integration-e2e.mjs';
import './suites/15-closeout.mjs';
import './suites/16-chapter-events.mjs';
import './suites/17-trace-graph.mjs';
import './suites/18-channel-observability.mjs';

import { runAll, listTests } from './harness.mjs';

function readArg(name) {
    const flag = `--${name}=`;
    const eq = process.argv.find(a => a.startsWith(flag));
    if (eq) return eq.slice(flag.length);
    const i = process.argv.indexOf(`--${name}`);
    if (i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
    return null;
}

const suite = readArg('suite');

if (process.argv.includes('--list')) {
    const tests = listTests().sort((a, b) => a.order - b.order);
    for (const t of tests) console.log(`${String(t.order).padStart(3)}  ${t.suite.padEnd(11)}  ${t.title}`);
    console.log(`共 ${tests.length} 项`);
} else {
    runAll({ only: suite }).catch(err => {
        console.error('测试执行器异常终止:', err);
        process.exit(1);
    });
}
