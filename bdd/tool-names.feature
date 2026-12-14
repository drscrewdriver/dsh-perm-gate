# @bdd-source: src/tool-names.ts
# @bdd-anchor: SHELL_TOOLS
# @bdd-anchor: WRITE_TOOLS
# @bdd-anchor: PATH_AWARE_AUTO_ALLOW
# @bdd-anchor: READ_TOOLS
# @bdd-anchor: INTERNAL_TOOLS
# @bdd-anchor: NON_EXECUTOR_TOOLS
# @bdd-ladder: 5.10.79
# @bdd-hash: 0c91b2eb6a64

Feature: tool-names
  作为本仓维护者
  我需要 src/tool-names.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】tool-names 的导出面与锚点一致
    Given 源码文件 "src/tool-names.ts" 存在于当前工作树
    And 其导出面包含 `SHELL_TOOLS`、`WRITE_TOOLS`、`PATH_AWARE_AUTO_ALLOW`、`READ_TOOLS`、`INTERNAL_TOOLS`、`NON_EXECUTOR_TOOLS`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/tool-names.feature 的锚点与源码导出一一对应

  Scenario: 【现状】tool-names 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.79（rc 首版 5.10.79-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
