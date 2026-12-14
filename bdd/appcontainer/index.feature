# @bdd-source: src/appcontainer/index.ts
# @bdd-anchor: SandboxSettings
# @bdd-anchor: SandboxRewriteResult
# @bdd-anchor: SandboxCall
# @bdd-anchor: SandboxControllerDeps
# @bdd-anchor: isForbiddenWorkspace
# @bdd-anchor: SandboxController
# @bdd-ladder: 5.10.11
# @bdd-hash: 05955f965893

Feature: appcontainer/index
  作为本仓维护者
  我需要 src/appcontainer/index.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】appcontainer/index 的导出面与锚点一致
    Given 源码文件 "src/appcontainer/index.ts" 存在于当前工作树
    And 其导出面包含 `SandboxSettings`、`SandboxRewriteResult`、`SandboxCall`、`SandboxControllerDeps`、`isForbiddenWorkspace`、`SandboxController`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/appcontainer/index.feature 的锚点与源码导出一一对应

  Scenario: 【现状】appcontainer/index 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.11（rc 首版 5.10.11-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
