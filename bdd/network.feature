# @bdd-source: src/network.ts
# @bdd-anchor: NetworkMode
# @bdd-anchor: NETWORK_MODES
# @bdd-anchor: SandboxModeName
# @bdd-anchor: UnlistedAction
# @bdd-anchor: UnattributedAction
# @bdd-anchor: NetworkTarget
# @bdd-ladder: 5.10.56
# @bdd-hash: 40af62301f88

Feature: network
  作为本仓维护者
  我需要 src/network.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】network 的导出面与锚点一致
    Given 源码文件 "src/network.ts" 存在于当前工作树
    And 其导出面包含 `NetworkMode`、`NETWORK_MODES`、`SandboxModeName`、`UnlistedAction`、`UnattributedAction`、`NetworkTarget`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/network.feature 的锚点与源码导出一一对应

  Scenario: 【现状】network 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.56（rc 首版 5.10.56-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
