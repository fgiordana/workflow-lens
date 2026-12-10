// Runs an external program (git, gh, tar) with an argument list, never through a shell, with a
// timeout, an output cap and an optional abort signal. Never rejects: a missing program, a
// timeout or a non-zero exit come back as fields. No VS Code dependency.
import { execFile } from 'node:child_process';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The program was not found. */
  missing?: boolean;
  timedOut?: boolean;
  aborted?: boolean;
  /** The output went over maxBuffer (stdout is cut). */
  overflow?: boolean;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

/** The environment for git and gh: no prompts, pagers, colors or update checks. */
export function quietEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    GIT_OPTIONAL_LOCKS: '0',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_PAGER: 'cat',
    NO_COLOR: '1',
    CLICOLOR: '0',
    LC_ALL: 'C',
    ...extra,
  };
}

export function run(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof execFile> | undefined;
    try {
      child = execFile(
        cmd,
        args,
        {
          cwd: opts.cwd,
          timeout: opts.timeoutMs ?? 20_000,
          maxBuffer: opts.maxBuffer ?? 8 * 1024 * 1024,
          env: opts.env ?? quietEnv(),
          signal: opts.signal,
          windowsHide: true,
          encoding: 'utf8',
          shell: false,
        },
        (err, stdout, stderr) => {
          const out = typeof stdout === 'string' ? stdout : String(stdout ?? '');
          const errText = typeof stderr === 'string' ? stderr : String(stderr ?? '');
          if (!err) return resolve({ code: 0, stdout: out, stderr: errText });
          const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string };
          if (e.code === 'ENOENT') return resolve({ code: -1, stdout: '', stderr: errText, missing: true });
          if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return resolve({ code: -1, stdout: out, stderr: errText, aborted: true });
          if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve({ code: -1, stdout: out, stderr: errText, overflow: true });
          if (e.killed && e.signal) return resolve({ code: -1, stdout: out, stderr: errText, timedOut: true });
          resolve({ code: typeof e.code === 'number' ? e.code : 1, stdout: out, stderr: errText || e.message });
        },
      );
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: (e as Error).message, missing: (e as NodeJS.ErrnoException).code === 'ENOENT' });
      return;
    }
    child?.stdin?.end();
  });
}

/** Runs at most `limit` tasks at a time, in the order they were queued. */
export class Limiter {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  get busy(): number {
    return this.active + this.queue.length;
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const go = () => {
        this.active++;
        task()
          .then(resolve, reject)
          .finally(() => {
            this.active--;
            this.queue.shift()?.();
          });
      };
      if (this.active < this.limit) go();
      else this.queue.push(go);
    });
  }
}
