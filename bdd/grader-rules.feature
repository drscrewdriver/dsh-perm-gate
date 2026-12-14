# @bdd-source: src/grader-rules.ts
# @bdd-anchor: GRADER_RULES
# @bdd-anchor: graderRulesText
# @bdd-ladder: 5.10.47
# @bdd-hash: 602c9aff9d9f

Feature: grader-rules
  作为本仓维护者
  我需要 src/grader-rules.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】grader-rules 的导出面与锚点一致
    Given 源码文件 "src/grader-rules.ts" 存在于当前工作树
    And 其导出面包含 `GRADER_RULES`、`graderRulesText`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/grader-rules.feature 的锚点与源码导出一一对应

  Scenario: 【现状】grader-rules 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.47（rc 首版 5.10.47-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
