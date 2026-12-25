/**
 * 持续记忆访问控制与统一数据准入判定层 - 兼容门面 (Unified ACL Facade, v0.1.60)
 *
 * 已解耦拆分为三个职责单一的子模块，本文件作为物理同源重导出门面保留向后兼容：
 * - ./acl-participants.js: 权威可信参与者名单解析与别名/称谓消歧
 * - ./acl-ingress.js: 写入侧数据规范化、ACL 准入判定、越权提权防线与审计日志
 * - ./acl-egress.js: 准出侧 POV 知情范围路由与物理在场保密检验
 */

export {
    getContextParticipants,
    resolveCanonicalParticipant
} from './acl-participants.js';

export {
    normalizeWitness,
    validateMemoryAcl,
    normalizeAndValidateMemory,
    checkAclEscalation,
    recordAclAudit
} from './acl-ingress.js';

export {
    canRecipientAccessMemory
} from './acl-egress.js';
