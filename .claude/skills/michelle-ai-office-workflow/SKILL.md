---
name: michelle-ai-office-workflow
description: Use when starting or continuing an AI Office development task, following roadmap issues, handling CodeRabbit review feedback, or preparing a pull request.
---

# Michelle AI Office workflow

Use this shared workflow for Codex and Claude Code. `AGENTS.md`, this skill, and the task's acceptance criteria are the shared development standard. The user has granted standing permission to review, fix, validate, and merge eligible development PRs without asking again.

## Start and build

1. Read `AGENTS.md`, `README.md`, the relevant issue, and only applicable specs or code. For substantial work, resolve this project in Obsidian and retrieve only relevant notes.
2. Reuse the task's issue or create one before editing. Add it to Project 4 and set it to In Progress when work starts. Use one feature branch per issue and preserve unrelated user work.
3. Make the smallest change that meets acceptance criteria. Keep planned, partial, and implemented behavior distinct. Preserve secrets and approval boundaries.
4. Run checks required by the task and project. Review the diff and report checks truthfully. For CodeRabbit feedback, inspect the exact PR thread and relevant code, fix actionable findings, and verify the fix on the updated head.

## Review and merge

Review the actual PR diff and relevant callers. Fix blocking findings and validate again. Merge the current head automatically only when all of these are true:

- The PR is authorized development work, is not a draft, and has no explicit hold.
- Review has no unresolved blocking findings and all required checks pass for the exact current head SHA.
- The PR is mergeable and repository protections allow the merge.

Use a head-SHA guard where available. Do not bypass required approvals, dismiss blocking reviews, force-push, or merge with failing checks. If GitHub or branch protection blocks the merge, finish safe work and report the specific blocker without asking the user to repeat standing authorization.

After merge, verify the merge and linked issue closure, then set its board item to Done. Save a short verified handoff in Obsidian for substantial work.

## Example

If asked to fix a CodeRabbit comment, find the target PR and thread first. If no matching comment exists in the repository, ask for its link while continuing independent work. Do not guess which finding the user means.
