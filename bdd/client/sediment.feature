# @bdd-source: src/client/sediment.tsx
# @bdd-anchor: SedimentSectionProps
# @bdd-anchor: SedimentSection
# @bdd-ladder: 5.10.31
# @bdd-hash: 535dd460a4ff

Feature: client/sediment
  作为本仓维护者
  我需要 src/client/sediment.tsx 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】client/sediment 的导出面与锚点一致
    Given 源码文件 "src/client/sediment.tsx" 存在于当前工作树
    And 其导出面包含 `SedimentSectionProps`、`SedimentSection`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/client/sediment.feature 的锚点与源码导出一一对应

  Scenario: 【现状】client/sediment 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.31（rc 首版 5.10.31-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
