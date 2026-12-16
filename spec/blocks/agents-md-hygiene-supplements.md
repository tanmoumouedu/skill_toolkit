---
id: agents-md-hygiene-supplements
expects: auto
slots: [pr_reviewer_type]
---

## 补充规程（Execution Hygiene Supplements）

Five rules distilled from field incidents; they stack on the iron laws (precedence: below the laws, above ordinary skill clauses).

1. **Pre-Dispatch Workspace Hygiene**: before dispatching `{{pr_reviewer_type}}` via `task`, run `git status --short -uall`; any uncommitted change (`??` / `M` / `M`) outside the plan's declared `Files`（`PLAN_PATH=.` 时仅按 `SCOPE_DIRS` 判；`.kilo/`、`.cache/`、`*.tsbuildinfo` 自动豁免，与 Law1 同源） must be listed item by item in the evidence log and reported to the human as contamination risk. Never self-clean (`git stash`/`git checkout` are git writes): print the exact commands verbatim for the human to run — only an EXECUTING-authorized main Agent may execute them via host terminal after explicit naming + verbatim print + second confirmation. While contamination is not isolated, dispatching the Reviewer is forbidden: pause, report, re-dispatch after the human isolates it.
2. **Evidence Log Read-Before-Append**: before appending rework records to an existing test-evidence file, read it with the host's built-in read tool and confirm the current tail; edit old-string content must come verbatim from actual file content, never from memory; file writes go through the instance's own platform registry (never borrow another platform's channel names); a terminal redirect would bypass those write-path locks and silently skip their path checks, so it is never allowed; if read-back differs from expectation, rebuild edit parameters from the actual content.
3. **Cross-Reference Anchor Discipline**: sectioned docs with a revision lifecycle cross-reference by section/anchor name, never by line number — line numbers drift as soon as a section lands.
4. **Plan-vs-Review Conflict Resolution**: when a PR-Reviewer suggestion contradicts a plan Replacement block, decide by ① repo objective facts as the supreme standard (Fact Supremacy self-correction); ② reviewer suggestions with verifiable evidence (`路径:行号`) — verify first, evidence sound ⇒ adopt, refuted ⇒ keep the plan's intent and record the rebuttal; ③ preference-only suggestions — never obey unconditionally, judge by technical grounds and project constraints; ④ genuinely balanced conflicts escalate to the human. Verdicts and reasons must appear in the evidence log's Rework section.
5. **Test Fidelity & Anti-Green-Wash Audit**: tests passing (Exit 0) ≠ tests correct — cases/fixtures may carry shape drift, over-broad assertions or shallow mocks; every reviewer verifying a passing test must audit the fidelity of the test and its fixtures themselves, confirming they simulate the deepest, most dangerous real defect shape; never rubber-stamp on Exit Code 0 alone.
