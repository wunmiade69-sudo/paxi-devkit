// Shared output helpers for the doctor command wrappers.

export function printJson(value) { console.log(JSON.stringify(value, null, 2)); }

export function parseCsv(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} requires a comma-separated list.`);
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}
