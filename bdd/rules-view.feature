# @bdd-source: src/rules-view.ts
# @bdd-anchor: RulesViewCounts
# @bdd-anchor: RulesView
# @bdd-anchor: readRulesView
# @bdd-anchor: SETTINGS_RULES_VIEW_PATH
# @bdd-anchor: readRulesViewFromSettings
# @bdd-ladder: 5.10.72
# @bdd-hash: bb4d4d98329f

Feature: rules-view
  作为本仓维护者
  我需要 src/rules-view.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】rules-view 的导出面与锚点一致
    Given 源码文件 "src/rules-view.ts" 存在于当前工作树
    And 其导出面包含 `RulesViewCounts`、`RulesView`、`readRulesView`、`SETTINGS_RULES_VIEW_PATH`、`readRulesViewFromSettings`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/rules-view.feature 的锚点与源码导出一一对应

  Scenario: 【现状】rules-view 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.72（rc 首版 5.10.72-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
