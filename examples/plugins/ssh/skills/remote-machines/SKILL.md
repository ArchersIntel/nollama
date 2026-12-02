---
name: remote-machines
description: How to work on another computer over SSH with the ssh_* tools - connecting, running commands safely on Linux or Windows, editing files, copying files, and using interactive programs.
---

# Working on a remote computer

## Connect
1. `ssh_hosts` lists the hosts set up in the user's `~/.ssh/config`. Use one of those names, or what the user gives (`user@host`).
2. `ssh_connect`. The result says what the machine is: OS, user, shell, whether `sudo` works without a password, or for Windows whether it's an administrator. Keep this in mind for every command.
3. If connecting fails, tell the user exactly what the error says to do. For example, an unknown host has to be trusted once by the user in a terminal, and a refused login means their key isn't on the server. Never try to get around host key checks, and never ask the user for a password.

## Running commands
- **Linux/macOS:** bash syntax. **Windows:** PowerShell syntax (`Get-ChildItem`, `Get-Content`, `$env:PATH`). Check which one before writing a command.
- Look before you change anything: read config files, check service status, check free disk space, see what's installed.
- `cd` carries over between `ssh_run` calls, but `export` / variables do not. Put things that belong together in one command.
- For long jobs (builds, downloads), give `timeout_sec`. For servers or things that never end, start them in the background (`nohup cmd > log.txt 2>&1 &`) and check the log, or use `ssh_terminal`.
- Read the exit code. When it isn't 0, read the error and find the cause before trying something else.
- `sudo`: when the session says sudo needs a password, don't try it. Tell the user the command to run themselves.

## Files
- `ssh_read` to look at a file, `ssh_write` to write a whole file, `ssh_upload` / `ssh_download` to copy files between this computer and the remote one.
- Before changing a config file, keep a copy: `cp file file.bak` (Windows: `Copy-Item file file.bak`). Then say where the backup is.

## Interactive programs
`ssh_terminal` is a live terminal: send keys like `{enter}`, `{ctrl+c}`, `y{enter}`, and read what comes back. Use it for:
- prompts that need an answer;
- a REPL (`python3{enter}`);
- watching something with `top`, `htop` or `tail -f`. Stop those with `{ctrl+c}` or `q`.

## Be careful
This is a real machine, often someone's server.
- Ask the user before anything destructive or hard to undo:
  - deleting data, `rm -rf`, formatting or partitioning disks;
  - changing firewall or SSH settings (you could lock everyone out);
  - stopping important services, rebooting or shutting down;
  - installing or removing software, changing users or permissions.
- Never print, copy or send secrets (keys, passwords, tokens, `.env` files) unless the user asked for that exact thing.
- After you're done, say what you changed on the machine, so the user can undo it.
