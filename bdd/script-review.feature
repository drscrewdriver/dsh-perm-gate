# @bdd-source: src/script-review.ts
# @bdd-anchor: ScriptRef
# @bdd-anchor: scriptRefs
# @bdd-anchor: ScriptContent
# @bdd-anchor: SCRIPT_REVIEW_MAX_BODY_CHARS
# @bdd-anchor: SCRIPT_REVIEW_MAX_FILE_BYTES
# @bdd-anchor: SCRIPT_REVIEW_MAX_FILES
# @bdd-ladder: 5.10.75
# @bdd-hash: 0c30aeadef30

Feature: script-review
  作为本仓维护者
  我需要 src/script-review.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】script-review 的导出面与锚点一致
    Given 源码文件 "src/script-review.ts" 存在于当前工作树
    And 其导出面包含 `ScriptRef`、`scriptRefs`、`ScriptContent`、`SCRIPT_REVIEW_MAX_BODY_CHARS`、`SCRIPT_REVIEW_MAX_FILE_BYTES`、`SCRIPT_REVIEW_MAX_FILES`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/script-review.feature 的锚点与源码导出一一对应

  Scenario: 【现状】script-review 的镜像随版本切片发布
    Given 版本阶梯把该文件安排在 5.10.75（rc 首版 5.10.75-rc.1）
    When 该版本发布
    Then 镜像与本切片同 commit 进入发布物
