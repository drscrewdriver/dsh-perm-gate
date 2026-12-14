# @bdd-source: src/redact.ts
# @bdd-anchor: DEFAULT_MAX_COMMAND_CHARS
# @bdd-anchor: DEFAULT_MAX_ARG_CHARS
# @bdd-anchor: RedactOptions
# @bdd-anchor: redactCommandText
# @bdd-anchor: RedactArgsOptions
# @bdd-anchor: redactArgs
# @bdd-ladder: 5.10.65
# @bdd-hash: 531718123e36

Feature: redact
  作为本仓维护者
  我需要 src/redact.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】redact 的导出面与锚点一致
    Given 源码文件 "src/redact.ts" 存在于当前工作树
    And 其导出面包含 `DEFAULT_MAX_COMMAND_CHARS`、`DEFAULT_MAX_ARG_CHARS`、`RedactOptions`、`redactCommandText`、`RedactArgsOptions`、`redactArgs`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/redact.feature 的锚点与源码导出一一对应

  Scenario: 【现状】redact 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.65（rc 首版 5.10.65-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
