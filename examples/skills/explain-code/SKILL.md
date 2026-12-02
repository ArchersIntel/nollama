---
name: explain-code
description: Explain what a piece of code or a source file does, for someone new to it.
---

# Explaining code

- If given a path, read it with `read_file` first. Never guess at code you have not seen.
- Start with one sentence: what the code is for.
- Then walk through the main flow in order, naming the functions involved.
- Point out anything surprising: side effects, error handling gaps, global state.
- Use short code quotes only where they help. Keep the whole answer under 300 words unless asked for more.
