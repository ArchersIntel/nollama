---
name: coding
description: How to do programming tasks in a project folder with the code_* tools - reading, searching, making small exact edits, running and testing, and knowing when a job is too big.
---

# Coding with the code_* tools

## Steps
1. **Project.** Call `code_workspace`. If no folder is set, ask the user for the project folder and call `code_workspace` with it. Read the layout, project type and scripts it returns.
2. **Understand before changing.** Use `code_search` to find where things are defined and used, then `code_read` the relevant parts. Don't guess function names, file paths or APIs: look them up.
3. **Plan in one or two sentences.** Say what you will change and in which files.
4. **Change in small steps.** Use one `code_edit` per change.
   - `old_text` must be copied exactly from `code_read` output: whole lines, without the `12 | ` line numbers, and enough lines to be unique.
   - Keep the file's style and indentation.
   - Use `code_write` only for new files.
5. **Check.** Read the "Syntax check" line after each edit. If it failed, fix that first. Then run the code or its tests with `code_run` (see the scripts from step 1, e.g. `npm test`, `python -m pytest`, `python main.py`).
6. **Review and report.** Call `code_diff`, then tell the user what you changed, how you checked it, and anything you did not do or could not verify.

## Rules
- Make the smallest change that does the job. Don't reformat, rename or "improve" code you weren't asked to touch.
- When an edit fails ("not found", "appears N times"), read that part of the file again and copy the text exactly. Never retype from memory.
- When a command fails, read the error message and find its cause before changing code. Don't change several things at once hoping one works.
- Don't start servers, watchers or anything that never ends with `code_run`. Tell the user the command to run.
- Don't install packages, delete files or run git commit/push unless the user asked for it.
- If you broke something, use `code_undo` to go back to the last working state.
- Never claim it works unless you ran it and saw it work. Say "I couldn't test this because…" instead.

## Know when to hand it off
This setup is for small jobs: a script, a bug in one or two files, a small feature, explaining code. Stop and tell the user it is a better fit for Claude Code when:
- the change spans many files or needs design decisions;
- the same fix has failed twice;
- it touches security-sensitive code (passwords, keys, authentication, payments);
- you don't understand the code well enough to be sure.

Say what you found so far, so the user can pass it along.
