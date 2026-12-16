---
id: agents-md-shell-policy
expects: auto
slots: []
---
## 终端命令执行硬性规范

Commands are audited one at a time; a compound command hides which segment triggered a suspension, so keep each call to a single standalone command.

1. **No chained/compound commands**: never join with logical operators (`&&`, `||`, `;`), never pipe (`|` — a pure read-only pipeline whose every segment independently hits the MCP allowlist is the single controlled exception), never write files via redirection (`>`, `>>` — use dedicated file-writing tools), never background with `&`.
2. **One atomic command per call**: each terminal tool call contains exactly one standalone atomic command; use path-argument forms (`npm --prefix frontend run build`) or split across separate tool rounds instead of chaining.
