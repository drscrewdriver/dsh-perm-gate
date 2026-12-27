/**
 * hosts.mjs —— 宿主版本枚举的**唯一事实源**。
 *
 * 迁移基线：improve-dsh-plugins/enum-peer-migration/INDEX.md §A。
 * 枚举口径（2026-10-04 用户决定，覆盖 INDEX §E「矩阵未绿不收」的起点纪律）：
 * **起步即全量收入 npm 上六条线（0.1.0/0.1.1/0.1.2/0.1.5/0.1.7/0.2.0）的全部 rc**，
 * 由本地隔离矩阵逐格验证后**删红留绿**；矩阵结论落 `.compat-results/`。
 * 升级流程：本数组加版本 → `node scripts/sync-hosts.mjs --write` → 矩阵绿 → 发版。
 * 本数组与由它生成的三处声明（package.json peerDependencies / package.json
 * engines.dsh / dsh.plugin.json engines.dsh）**禁止手改**。
 */

/** 全部声明支持的宿主 rc（冻结；新增只在此处追加）。 */
export const supportedHosts = Object.freeze([
  // 0.1.0 线（5 个 rc）
  '0.1.0-rc.2',
  '0.1.0-rc.3',
  '0.1.0-rc.6',
  '0.1.0-rc.7',
  '0.1.0-rc.8',
  // 0.1.1 线（2 个 rc）
  '0.1.1-rc.1',
  '0.1.1-rc.2',
  // 0.1.2 线（1 个 rc；alpha 不入列）
  '0.1.2-rc.1',
  // 0.1.5 线（3 个 rc）
  '0.1.5-rc.1',
  '0.1.5-rc.2',
  '0.1.5-rc.3',
  // 0.1.7 线（2 个 rc）
  '0.1.7-rc.1',
  '0.1.7-rc.2',
  // 0.2.0 线（2 个 rc）
  '0.2.0-rc.1',
  '0.2.0-rc.2',
  // 0.2.1 线（3 个 rc；alpha 不入列）
  '0.2.1-rc.1',
  '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.4', '0.2.1-rc.5',
  // 0.2.2 线（rc.1 起；alpha 不入列）
  '0.2.2-rc.1',
  '0.3.0-rc.1',
  // 0.3.0-rc.2（2026-12-17）：CUA 转内置设置车。本插件不触 CUA 包/内置设置行，
  // 审批面在 rc.2 零 diff（ApprovalCard 未改）。
  '0.3.0-rc.2',
  // 0.3.0-rc.3（2026-12-17）：审批卡新增可选 rejectCountdown（宿主强期限的「拒绝(Ns)」
  // 文案 + 动指针/焦点即清除），只加**可选** prop、不动我们注入的
  // conversation.approval.detail 插槽契约 → 本插件零改动即可共存。
  '0.3.0-rc.3',
  '0.4.0-rc.1',
])

/** peerDependencies / engines.dsh 共用的枚举串（精确枚举无暗坑，INDEX §B）。 */
export const peerRange = `>=${supportedHosts[0]} <0.5.0-0`
/** 已实测宿主细胞：仅供 README 展示 / 矩阵脚本，不再下发给 peer。 */
export const hostCells = supportedHosts.join(' || ')

/** 本地开发与矩阵默认宿主（devDependencies 若引入宿主包一律钉这里）。 */
export const developmentHost = '0.2.1-rc.5'

/**
 * peer 闸门指向的宿主子包（本插件 client 半区声明消费的宿主契约面；四包经
 * 2026-10-05 农场六线 node_modules 实查在六条线全部存在）。宿主运行时闸门
 * （dsh-app-boot evaluatePluginCompatibility）把**每个** dsh-* peer 对着宿主
 * 运行时版本做全枚举匹配——peer 字段语义是宿主白名单，不是子包版本表，
 * 因此三分包一律全枚举，不做按代拆分。
 *
 * 三 peer 维持 `peerDependenciesMeta.optional: true`（与 input-traffic 的必需化
 * 决定**相反**，spec §3.1-3）：本插件带独立 CLI（`dsh-perm-gate`），在非宿主
 * 环境单独 npm 安装是受支持路径，optional 免去拖装宿主 client 包；而宿主
 * profile 安装走 autoInstallPeers:false + hoisted，peer 从不进 registry，闸门
 * 强制力由运行时预检承担，optional 与否不影响白名单语义（tidy-display 先例）。
 * `@deepseek-ai/cordis` 不在此列：它不随宿主线走，单独保留 `^4.0.1` 必需。
 */
export const hostPeerPackages = Object.freeze([
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-client-ui-renderer',
  '@deepseek-ai/dsh-client-ui-settings',
  // 2026-10-28 rc.4 批次补入：以下两 peer 自 rc.2 批次起在 package.json 手工存在但不在
  // 单源清单内 → 尾位漂移 rc.3（本批门禁捕得）。入列后由 sync-hosts 同串接管。
  '@deepseek-ai/dsh-settings',
  '@deepseek-ai/dsh-client-ui-conversation',
])
