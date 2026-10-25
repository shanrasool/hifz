// Child-process seam so CLI brains can be tested with fake processes.
export interface ProcHandle {
  lines: AsyncIterable<string>; // stdout, split by newline
  stderr: Promise<string>;
  exited: Promise<number>;
  kill(): void;
}
export type SpawnFn = (cmd: string[], opts: { stdin?: string; cwd?: string; env?: Record<string, string | undefined> }) => ProcHandle;

export async function* splitLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of stream as any as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { yield buf.slice(0, i); buf = buf.slice(i + 1); }
  }
  if (buf) yield buf;
}

export const bunSpawn: SpawnFn = (cmd, opts) => {
  const p = Bun.spawn(cmd, { cwd: opts.cwd, env: opts.env as Record<string, string>, stdin: opts.stdin !== undefined ? "pipe" : "ignore", stdout: "pipe", stderr: "pipe" });
  if (opts.stdin !== undefined) { p.stdin!.write(opts.stdin); p.stdin!.end(); }
  return { lines: splitLines(p.stdout), stderr: new Response(p.stderr).text(), exited: p.exited, kill: () => p.kill() };
};
