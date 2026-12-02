---
name: toolsmith
description: How to build a new tool for yourself with create_tool. Load this before creating or fixing a tool.
---

# Building your own tools

Make a tool when the user needs something you can't do with your current tools, and it can be done with Node.js code on this computer: reading or converting files, calling a web API, doing exact maths or text processing, querying a local service.

Don't make a tool for things you can do by just answering. Don't make one that duplicates an existing tool.

## Steps

1. Pick a short snake_case `name` that says what it does: `word_count`, `get_weather`, `csv_to_json`.
2. Write a `description` that says what it does, what it returns and when to use it. You will rely on it later.
3. Define `parameters` as a JSON Schema object. Keep arguments few and simple (strings, numbers, booleans). Put each required one in `required`.
4. Write `code`: the body of `async function run(args, ctx)`.
5. Call `create_tool` with `test_args`, so it runs once straight away.
6. If the test fails, read the error, fix the code and call `create_tool` again with `overwrite: true`. Stop after 3 failed tries and tell the user what is going wrong.
7. Once it works, call the new tool to finish the user's request.

## Rules for the code

- Read inputs from `args` (for example `args.city`). Check them and `throw new Error('...')` with a clear message if they are wrong.
- `return` a string, or a plain object or array (it is turned into JSON). Keep results short: trim long text to a few thousand characters.
- Only Node.js built-ins are available: `require('fs')`, `require('path')`, `require('os')`, `require('child_process')`, `require('crypto')`, and the global `fetch`. **No npm packages.**
- `await` is allowed. Pass `{ signal: ctx.signal }` to `fetch` so the user's Stop button works.
- `ctx.log(...)` writes to the Extensions → Logs tab, which helps with debugging.
- No API keys or passwords in the code. If a service needs a key, have the tool read it from an environment variable and say so in the description.
- Set `confirm: true` if the tool writes or deletes files, runs programs, or sends data anywhere. The user is then asked before every call.

## Example

```json
{
  "name": "word_count",
  "description": "Count the words, lines and characters in a piece of text. Use for exact counts.",
  "parameters": {
    "type": "object",
    "properties": { "text": { "type": "string", "description": "The text to count" } },
    "required": ["text"]
  },
  "code": "const text = String(args.text ?? '');\nconst words = text.split(/\\s+/).filter(Boolean).length;\nconst lines = text ? text.split('\\n').length : 0;\nreturn { words, lines, characters: text.length };",
  "test_args": { "text": "hello there\nworld" }
}
```
