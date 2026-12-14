# @bdd-source: src/scan-text.ts
# @bdd-anchor: CONTENT_ARG_KEYS
# @bdd-anchor: OPERATION_ARG_KEYS
# @bdd-anchor: ScanKeyPolicy
# @bdd-anchor: mergeScanKeys
# @bdd-anchor: operationText
# @bdd-anchor: keywordScanText
# @bdd-ladder: 5.10.74
# @bdd-hash: b9d5c4b28229

Feature: scan-text
  作为本仓维护者
  我需要 src/scan-text.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】scan-text 的导出面与锚点一致
    Given 源码文件 "src/scan-text.ts" 存在于当前工作树
    And 其导出面包含 `CONTENT_ARG_KEYS`、`OPERATION_ARG_KEYS`、`ScanKeyPolicy`、`mergeScanKeys`、`operationText`、`keywordScanText`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/scan-text.feature 的锚点与源码导出一一对应

  Scenario: 【现状】scan-text 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.74（rc 首版 5.10.74-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
