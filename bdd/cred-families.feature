# @bdd-source: src/cred-families.ts
# @bdd-anchor: CredFamily
# @bdd-anchor: CRED_FAMILY_IDS
# @bdd-anchor: CRED_FAMILIES
# @bdd-anchor: familyOfPath
# @bdd-ladder: 5.10.39
# @bdd-hash: 60d9be359cc3

Feature: cred-families
  作为本仓维护者
  我需要 src/cred-families.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】cred-families 的导出面与锚点一致
    Given 源码文件 "src/cred-families.ts" 存在于当前工作树
    And 其导出面包含 `CredFamily`、`CRED_FAMILY_IDS`、`CRED_FAMILIES`、`familyOfPath`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/cred-families.feature 的锚点与源码导出一一对应

  Scenario: 【现状】cred-families 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.39（rc 首版 5.10.39-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
