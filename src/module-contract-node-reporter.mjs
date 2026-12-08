function errorInfo(error) {
  if (!error) return undefined;
  return { message: error.message ?? String(error), stack: error.stack, cause: error.cause?.message };
}

export default async function* report(source) {
  for await (const { type, data } of source) {
    let item;
    if ((type === 'test:pass' || type === 'test:fail') && data.details?.type !== 'suite') {
      item = { kind: 'test', file: data.file, name: data.name,
        status: data.skip ? 'skip' : data.todo ? 'todo' : type === 'test:pass' ? 'pass' : 'fail',
        durationMs: data.details?.duration_ms, error: errorInfo(data.details?.error) };
    } else if (type === 'test:summary' && !data.file) {
      item = { kind: 'summary', counts: data.counts, durationMs: data.duration_ms };
    } else if (type === 'test:stderr') {
      item = { kind: 'diagnostic', file: data.file, message: data.message };
    }
    if (item) yield JSON.stringify(item) + '\n';
  }
}
