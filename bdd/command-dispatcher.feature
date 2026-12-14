# @bdd-source: src/command-dispatcher.ts
# @bdd-anchor: registerParser
# @bdd-anchor: clearParsers
# @bdd-anchor: dispatchCommand
# @bdd-anchor: getParsers
# @bdd-ladder: 5.10.34
# @bdd-hash: 382bac035d9b

Feature: command-dispatcher
  作为本仓维护者
  我需要 src/command-dispatcher.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】command-dispatcher 的导出面与锚点一致
    Given 源码文件 "src/command-dispatcher.ts" 存在于当前工作树
    And 其导出面包含 `registerParser`、`clearParsers`、`dispatchCommand`、`getParsers`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/command-dispatcher.feature 的锚点与源码导出一一对应

  Scenario: 【现状】command-dispatcher 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.34（rc 首版 5.10.34-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
