# @bdd-source: src/host-llm.ts
# @bdd-anchor: HostLlmRequest
# @bdd-anchor: HostLlmChunk
# @bdd-anchor: HostLlmLike
# @bdd-anchor: HostModelSelection
# @bdd-anchor: DEFAULT_HOST_MODEL
# @bdd-anchor: HostCallOptions
# @bdd-ladder: 5.10.49
# @bdd-hash: 5f89aa373cb0

Feature: host-llm
  作为本仓维护者
  我需要 src/host-llm.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】host-llm 的导出面与锚点一致
    Given 源码文件 "src/host-llm.ts" 存在于当前工作树
    And 其导出面包含 `HostLlmRequest`、`HostLlmChunk`、`HostLlmLike`、`HostModelSelection`、`DEFAULT_HOST_MODEL`、`HostCallOptions`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/host-llm.feature 的锚点与源码导出一一对应

  Scenario: 【现状】host-llm 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.49（rc 首版 5.10.49-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
