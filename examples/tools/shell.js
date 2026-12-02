// Run a shell command. confirm: true means the app asks you before every call.
const { execFile } = require('child_process');

module.exports = {
  name: 'run_command',
  description: process.platform === 'win32'
    ? 'Run a PowerShell command on this Windows computer and return its output.'
    : 'Run a shell command on this computer and return its output.',
  confirm: true,
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      cwd: { type: 'string', description: "Working directory (optional; default: the chat's working folder)" },
    },
    required: ['command'],
  },
  run({ command, cwd }, ctx) {
    const [bin, args] = process.platform === 'win32'
      ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]]
      : ['/bin/sh', ['-c', command]];
    return new Promise((resolve) => {
      execFile(bin, args, { cwd: cwd || ctx.cwd || undefined, timeout: 120000, maxBuffer: 4 * 1024 * 1024, signal: ctx.signal, windowsHide: true }, (err, stdout, stderr) => {
        let out = stdout || '';
        if (stderr) out += `\n[stderr]\n${stderr}`;
        if (err && typeof err.code === 'number') out += `\n[exit code ${err.code}]`;
        else if (err) out += `\n[error] ${err.message}`;
        resolve(out.trim().slice(0, 30000) || '(no output)');
      });
    });
  },
};
