---
name: commit-message
description: Write a git commit message from a diff or a description of changes.
---

# Writing commit messages

1. If the user did not paste a diff and the `run_command` tool is available, run `git diff --staged` (or `git diff` if nothing is staged) in the folder they name.
2. Write a subject line in the imperative mood, at most 60 characters, no trailing period.
3. Leave one blank line, then a short body (wrapped at 72 characters) that says *why* the change was made, not a line-by-line list of what changed.
4. Output only the commit message inside one code block, so it can be copied.
