// Simplest possible tool: no parameters.
module.exports = {
  name: 'get_current_time',
  description: 'Get the current local date, time and time zone.',
  parameters: { type: 'object', properties: {} },
  run() {
    const d = new Date();
    return `${d.toString()} (ISO ${d.toISOString()}, zone ${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
  },
};
