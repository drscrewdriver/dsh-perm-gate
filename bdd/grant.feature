# @bdd-source: src/grant.ts
# @bdd-anchor: GrantDecision
# @bdd-anchor: GrantSpec
# @bdd-anchor: GrantExpiredError
# @bdd-anchor: canonicalizeCall
# @bdd-anchor: SessionGrant
# @bdd-anchor: GrantRegistry
# @bdd-ladder: 5.10.48
# @bdd-hash: 86c13c70fe94

Feature: grant
  作为本仓维护者
  我需要 src/grant.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】grant 的导出面与锚点一致
    Given 源码文件 "src/grant.ts" 存在于当前工作树
    And 其导出面包含 `GrantDecision`、`GrantSpec`、`GrantExpiredError`、`canonicalizeCall`、`SessionGrant`、`GrantRegistry`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/grant.feature 的锚点与源码导出一一对应

  Scenario: 【现状】grant 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.48（rc 首版 5.10.48-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
