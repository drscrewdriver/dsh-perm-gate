# @bdd-source: src/command-semantics.ts
# @bdd-anchor: CommandFamily
# @bdd-anchor: DestructivenessLevel
# @bdd-anchor: CommandSemantics
# @bdd-anchor: ClassificationResult
# @bdd-anchor: CommandParser
# @bdd-ladder: 5.10.36
# @bdd-hash: 5890039c4080

Feature: command-semantics
  作为本仓维护者
  我需要 src/command-semantics.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】command-semantics 的导出面与锚点一致
    Given 源码文件 "src/command-semantics.ts" 存在于当前工作树
    And 其导出面包含 `CommandFamily`、`DestructivenessLevel`、`CommandSemantics`、`ClassificationResult`、`CommandParser`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/command-semantics.feature 的锚点与源码导出一一对应

  Scenario: 【现状】command-semantics 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.36（rc 首版 5.10.36-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
