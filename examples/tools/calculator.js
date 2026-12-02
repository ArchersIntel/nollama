// A file can export an array of tools.
module.exports = [
  {
    name: 'calculate',
    description: 'Evaluate an arithmetic expression exactly. Supports + - * / % ** ( ) and Math functions like sqrt, sin, log, round, PI.',
    parameters: {
      type: 'object',
      properties: { expression: { type: 'string', description: 'For example: (2 + 3) * sqrt(16)' } },
      required: ['expression'],
    },
    run({ expression }) {
      if (!/^[\d\s+\-*/%().,a-zA-Z_]*$/.test(expression)) throw new Error('Only numbers, operators and Math functions are allowed');
      const names = expression.match(/[a-zA-Z_]+/g) || [];
      for (const n of names) if (!(n in Math)) throw new Error(`Unknown name "${n}"`);
      const keys = Object.getOwnPropertyNames(Math);
      const fn = new Function(...keys, `return (${expression});`);
      return String(fn(...keys.map((k) => Math[k])));
    },
  },
];
