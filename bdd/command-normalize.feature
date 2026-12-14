# @bdd-source: src/command-normalize.ts
# @bdd-anchor: NormalizedText
# @bdd-anchor: NormalizeOptions
# @bdd-anchor: normalizeCommandText
# @bdd-anchor: isOwnLauncher
# @bdd-anchor: executableVariants
# @bdd-anchor: allVariants
# @bdd-ladder: 5.10.35
# @bdd-hash: 73167ae305ed

Feature: command-normalize
  作为本仓维护者
  我需要 src/command-normalize.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】command-normalize 的导出面与锚点一致
    Given 源码文件 "src/command-normalize.ts" 存在于当前工作树
    And 其导出面包含 `NormalizedText`、`NormalizeOptions`、`normalizeCommandText`、`isOwnLauncher`、`executableVariants`、`allVariants`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/command-normalize.feature 的锚点与源码导出一一对应

  Scenario: 【现状】command-normalize 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.35（rc 首版 5.10.35-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
