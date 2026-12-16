# spec/anchor-library — 锚文本契约库

本目录存放平台文件的条款锚文本原稿，仅供人工查阅与条款溯源。

- 唯一执法事实源是 `checks/registry.mjs` 的 CLAUSES / DERIVED_CLAUSES 登记；本目录不参与产物装配（`checks/build-agents.mjs` 只读 `spec/blocks/`）。
- 修改锚文本必须改 spec/ 源（`spec/blocks/` 对应块或 `spec/platform/*/manifest.json` 登记），再运行 `node checks/build-agents.mjs` 重生成三端平台文件，并以 `node checks/build-agents.mjs --check` 与 `node checks/run.mjs` 验证；三端平台文件是生成物，严禁手改（手改被新鲜度闸判红）。
