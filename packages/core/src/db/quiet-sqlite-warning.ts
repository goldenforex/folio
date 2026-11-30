// node:sqlite prints an ExperimentalWarning on first use; it is expected and not actionable.
const origEmit = process.emitWarning;
process.emitWarning = function (warning: string | Error, ...rest: any[]) {
  const msg = typeof warning === 'string' ? warning : warning?.message;
  if (msg && /SQLite is an experimental feature/.test(msg)) return;
  return (origEmit as any).call(process, warning, ...rest);
} as typeof process.emitWarning;
