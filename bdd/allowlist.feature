# @bdd-source: src/allowlist.ts
# @bdd-anchor: SettingsRulesScope
# @bdd-anchor: listAllowFromRulesDoc
# @bdd-anchor: appendAllowToSettings
# @bdd-anchor: replaceAllowInSettings
# @bdd-anchor: appendAllowCommand
# @bdd-anchor: listAllowCommands
# @bdd-ladder: 5.10.8
# @bdd-hash: 95b10fe4e376

Feature: allowlist
  作为本仓维护者
  我需要 src/allowlist.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】allowlist 的导出面与锚点一致
    Given 源码文件 "src/allowlist.ts" 存在于当前工作树
    And 其导出面包含 `SettingsRulesScope`、`listAllowFromRulesDoc`、`appendAllowToSettings`、`replaceAllowInSettings`、`appendAllowCommand`、`listAllowCommands`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/allowlist.feature 的锚点与源码导出一一对应

  Scenario: 【现状】allowlist 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.8（rc 首版 5.10.8-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
