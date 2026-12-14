# @bdd-source: src/pwsh-alias.ts
# @bdd-anchor: PWSH_ALIASES
# @bdd-anchor: expandPwshAlias
# @bdd-anchor: pwshAliasVariants
# @bdd-anchor: expandLeadingProgram
# @bdd-ladder: 5.10.63
# @bdd-hash: 574304e5a980

Feature: pwsh-alias
  作为本仓维护者
  我需要 src/pwsh-alias.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】pwsh-alias 的导出面与锚点一致
    Given 源码文件 "src/pwsh-alias.ts" 存在于当前工作树
    And 其导出面包含 `PWSH_ALIASES`、`expandPwshAlias`、`pwshAliasVariants`、`expandLeadingProgram`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/pwsh-alias.feature 的锚点与源码导出一一对应

  Scenario: 【现状】pwsh-alias 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.63（rc 首版 5.10.63-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
