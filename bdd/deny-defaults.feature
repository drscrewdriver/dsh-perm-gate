# @bdd-source: src/deny-defaults.ts
# @bdd-anchor: DEFAULT_DENY_KEYWORDS
# @bdd-anchor: DEFAULT_DENY_KEYWORD_EXEMPT_TOOLS
# @bdd-ladder: 5.10.41
# @bdd-hash: 7db96168076d

Feature: deny-defaults
  作为本仓维护者
  我需要 src/deny-defaults.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】deny-defaults 的导出面与锚点一致
    Given 源码文件 "src/deny-defaults.ts" 存在于当前工作树
    And 其导出面包含 `DEFAULT_DENY_KEYWORDS`、`DEFAULT_DENY_KEYWORD_EXEMPT_TOOLS`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/deny-defaults.feature 的锚点与源码导出一一对应

  Scenario: 【现状】deny-defaults 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.41（rc 首版 5.10.41-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
