# @bdd-source: src/unattended.ts
# @bdd-anchor: UnattendedMode
# @bdd-anchor: MODE_PRESETS
# @bdd-anchor: UNATTENDED_MODES
# @bdd-anchor: UnattendedSwitches
# @bdd-anchor: resolveTierMode
# @bdd-anchor: isHumanFree
# @bdd-ladder: 5.10.81
# @bdd-hash: aabd21ef93eb

Feature: unattended
  作为本仓维护者
  我需要 src/unattended.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】unattended 的导出面与锚点一致
    Given 源码文件 "src/unattended.ts" 存在于当前工作树
    And 其导出面包含 `UnattendedMode`、`MODE_PRESETS`、`UNATTENDED_MODES`、`UnattendedSwitches`、`resolveTierMode`、`isHumanFree`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/unattended.feature 的锚点与源码导出一一对应

  Scenario: 【现状】unattended 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.81（rc 首版 5.10.81-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
