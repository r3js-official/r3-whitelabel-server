/** One line per event on stdout (stderr for errors): `text` for people, `json` for log collectors. */
export function createLog(format = 'text', {out = process.stdout, err = process.stderr} = {}) {
  const write = (level, msg, fields) => {
    const time = new Date().toISOString();
    const stream = level === 'error' ? err : out;
    if (format === 'json') stream.write(`${JSON.stringify({time, level, msg, ...fields})}\n`);
    else stream.write(`${time} ${level.toUpperCase().padEnd(5)} ${msg}${fields && Object.keys(fields).length ? ` ${JSON.stringify(fields)}` : ''}\n`);
  };
  return {
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
  };
}
