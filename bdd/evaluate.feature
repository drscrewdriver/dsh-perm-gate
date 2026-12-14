# @bdd-source: src/evaluate.ts
# @bdd-anchor: ToolCallContext
# @bdd-anchor: Decision
# @bdd-anchor: SHELL_TOOLS
# @bdd-anchor: ruleMatches
# @bdd-anchor: decideRules
# @bdd-ladder: 5.10.44
# @bdd-hash: 71a004ee4c3d

Feature: evaluate
  作为本仓维护者
  我需要 src/evaluate.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】evaluate 的导出面与锚点一致
    Given 源码文件 "src/evaluate.ts" 存在于当前工作树
    And 其导出面包含 `ToolCallContext`、`Decision`、`SHELL_TOOLS`、`ruleMatches`、`decideRules`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/evaluate.feature 的锚点与源码导出一一对应

  Scenario: 【现状】evaluate 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.44（rc 首版 5.10.44-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
