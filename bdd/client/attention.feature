# @bdd-source: src/client/attention.ts
# @bdd-anchor: AttentionConfig
# @bdd-anchor: ATTENTION_DEFAULTS
# @bdd-anchor: EscalateInput
# @bdd-anchor: resetAttention
# @bdd-anchor: chime
# @bdd-anchor: escalateAsk
# @bdd-ladder: 5.10.20
# @bdd-hash: d84c18d8d9b3

Feature: client/attention
  作为本仓维护者
  我需要 src/client/attention.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】client/attention 的导出面与锚点一致
    Given 源码文件 "src/client/attention.ts" 存在于当前工作树
    And 其导出面包含 `AttentionConfig`、`ATTENTION_DEFAULTS`、`EscalateInput`、`resetAttention`、`chime`、`escalateAsk`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/client/attention.feature 的锚点与源码导出一一对应

  Scenario: 【现状】client/attention 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.20（rc 首版 5.10.20-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
