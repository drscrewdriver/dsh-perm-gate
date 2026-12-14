# @bdd-source: src/compiler.ts
# @bdd-anchor: CompiledPattern
# @bdd-anchor: PatternError
# @bdd-anchor: DEFAULT_MAX_STARS
# @bdd-anchor: compileGlob
# @bdd-anchor: compileLiteral
# @bdd-anchor: hashText
# @bdd-ladder: 5.10.37
# @bdd-hash: fb7ff8a55bfc

Feature: compiler
  作为本仓维护者
  我需要 src/compiler.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】compiler 的导出面与锚点一致
    Given 源码文件 "src/compiler.ts" 存在于当前工作树
    And 其导出面包含 `CompiledPattern`、`PatternError`、`DEFAULT_MAX_STARS`、`compileGlob`、`compileLiteral`、`hashText`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/compiler.feature 的锚点与源码导出一一对应

  Scenario: 【现状】compiler 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.37（rc 首版 5.10.37-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
