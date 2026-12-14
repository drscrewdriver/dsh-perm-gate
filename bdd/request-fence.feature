# @bdd-source: src/request-fence.ts
# @bdd-anchor: FenceVerdict
# @bdd-anchor: FenceRequest
# @bdd-anchor: ORIGIN_ENV
# @bdd-anchor: checkRead
# @bdd-anchor: checkWrite
# @bdd-anchor: MethodKind
# @bdd-ladder: 5.10.66
# @bdd-hash: d57b8cf67093

Feature: request-fence
  作为本仓维护者
  我需要 src/request-fence.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】request-fence 的导出面与锚点一致
    Given 源码文件 "src/request-fence.ts" 存在于当前工作树
    And 其导出面包含 `FenceVerdict`、`FenceRequest`、`ORIGIN_ENV`、`checkRead`、`checkWrite`、`MethodKind`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/request-fence.feature 的锚点与源码导出一一对应

  Scenario: 【现状】request-fence 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.66（rc 首版 5.10.66-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
