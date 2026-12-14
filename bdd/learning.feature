# @bdd-source: src/learning.ts
# @bdd-anchor: LearningSample
# @bdd-anchor: LearningDoc
# @bdd-anchor: SedimentEntry
# @bdd-anchor: LearningScope
# @bdd-anchor: GLOBAL_PREFIX
# @bdd-anchor: SESSION_PREFIX
# @bdd-ladder: 5.10.52
# @bdd-hash: fbcb9d5ee8a9

Feature: learning
  作为本仓维护者
  我需要 src/learning.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】learning 的导出面与锚点一致
    Given 源码文件 "src/learning.ts" 存在于当前工作树
    And 其导出面包含 `LearningSample`、`LearningDoc`、`SedimentEntry`、`LearningScope`、`GLOBAL_PREFIX`、`SESSION_PREFIX`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/learning.feature 的锚点与源码导出一一对应

  Scenario: 【现状】learning 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.52（rc 首版 5.10.52-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
