# @bdd-source: src/appcontainer/probe.ts
# @bdd-anchor: ProbeDerive
# @bdd-anchor: ProbeRegisteredState
# @bdd-anchor: LauncherProbe
# @bdd-anchor: parseProbeJson
# @bdd-anchor: probeCacheKey
# @bdd-anchor: runProbe
# @bdd-ladder: 5.10.12
# @bdd-hash: 58d2c6a4b796

Feature: appcontainer/probe
  作为本仓维护者
  我需要 src/appcontainer/probe.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】appcontainer/probe 的导出面与锚点一致
    Given 源码文件 "src/appcontainer/probe.ts" 存在于当前工作树
    And 其导出面包含 `ProbeDerive`、`ProbeRegisteredState`、`LauncherProbe`、`parseProbeJson`、`probeCacheKey`、`runProbe`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/appcontainer/probe.feature 的锚点与源码导出一一对应

  Scenario: 【现状】appcontainer/probe 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.12（rc 首版 5.10.12-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
