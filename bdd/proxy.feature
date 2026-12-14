# @bdd-source: src/proxy.ts
# @bdd-anchor: PROXY_ENV_NAMES
# @bdd-anchor: NO_PROXY_ENV_NAMES
# @bdd-anchor: DNS_TIMEOUT_MS
# @bdd-anchor: HEADERS_TIMEOUT_MS
# @bdd-anchor: MAX_CONNECTIONS
# @bdd-anchor: CLOSE_TIMEOUT_MS
# @bdd-ladder: 5.10.62
# @bdd-hash: b93e1bc50e27

Feature: proxy
  作为本仓维护者
  我需要 src/proxy.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】proxy 的导出面与锚点一致
    Given 源码文件 "src/proxy.ts" 存在于当前工作树
    And 其导出面包含 `PROXY_ENV_NAMES`、`NO_PROXY_ENV_NAMES`、`DNS_TIMEOUT_MS`、`HEADERS_TIMEOUT_MS`、`MAX_CONNECTIONS`、`CLOSE_TIMEOUT_MS`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/proxy.feature 的锚点与源码导出一一对应

  Scenario: 【现状】proxy 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.62（rc 首版 5.10.62-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
