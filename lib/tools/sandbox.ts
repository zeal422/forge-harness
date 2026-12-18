/**
 * Opt-in OS-level sandboxing for bash: when forge.json sets
 * `sandbox.mode = "namespace"`, commands run inside a bubblewrap namespace,
 * the whole filesystem read-only, the session workspace read-write, a private
 * /tmp and (unless `sandbox.network` is set) no network at all.
 *
 * Bubblewrap needs unprivileged user-namespace support, which not every host
 * grants. Availability is probed once and cached; when the probe fails the
 * command falls back to the software sandbox with an explicit warning so the
 * failure mode is honest instead of silently weakening or breaking the run.
 */
import { spawnSync } from 'node:child_process';
import { isVercelDeployment } from '../deploy-target';

export const BWRAP_BINARY = 'bwrap';

export interface NamespaceSandboxOptions {
  /** Absolute path of the read-write workspace root. */
  workspace: string;
  /** Absolute working directory (must be inside the workspace). */
  cwd: string;
  /** Whether the command may open sockets (forge.json sandbox.network). */
  network: boolean;
}

let probeCache: boolean | null = null;

export function resetSandboxProbeForTests(): void {
  probeCache = null;
}

function runProbe(workspace: string): boolean {
  try {
    const result = spawnSync(
      BWRAP_BINARY,
      [
        '--ro-bind',
        '/',
        '/',
        '--bind',
        workspace,
        workspace,
        '--dev-bind',
        '/dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        '--die-with-parent',
        '--unshare-all',
        '--',
        '/bin/true',
      ],
      {
        timeout: 10_000,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: '/tmp',
          TMPDIR: '/tmp',
          LANG: 'C.UTF-8',
          NODE_ENV: 'test',
        } as NodeJS.ProcessEnv,
      },
    );
    return result.status === 0;
  } catch {
    return false;
  }
}

/** True when bubblewrap namespaces work on this host; probed once, then cached. */
export function isNamespaceSandboxAvailable(workspace: string): boolean {
  if (probeCache === null) {
    probeCache = runProbe(workspace);
  }
  return probeCache;
}

export function buildBwrapArgs(options: NamespaceSandboxOptions): string[] {
  const args = [
    '--ro-bind',
    '/',
    '/',
    // The workspace is the only writable path; the rest of the fs is read-only.
    '--bind',
    options.workspace,
    options.workspace,
    '--dev-bind',
    '/dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--die-with-parent',
    // No pid/ipc/net/user namespace sharing: the process group is isolated and
    // the network is off unless the operator opted in.
    '--unshare-all',
  ];
  if (options.network) {
    args.push('--share-net');
  }
  // Keep build caches inside the sandbox so a jailed npm/go home never writes
  // outside the workspace.
  args.push('--setenv', 'HOME', options.workspace);
  args.push('--chdir', options.cwd);
  // Non-login shell: a login shell sources profile files from HOME and
  // would reintroduce variables the minimal child environment excludes.
  args.push('--', '/bin/bash', '-c', 'PLACEHOLDER_COMMAND');
  return args;
}

export type SpawnTarget = {
  /** What to pass to node's spawn: 'bash' runs plain, 'bwrap' runs sandboxed. */
  kind: 'bash' | 'bwrap';
  bin: string;
  args: string[];
  /** Warning emitted when a requested sandbox had to be skipped. */
  warning?: string;
};

/**
 * Resolves how a command should be spawned given the run's sandbox policy.
 * When the policy asks for a namespace but bubblewrap cannot run here, the
 * command still executes (the software blocklist stays in force) and the
 * warning is prepended to the tool output by the caller.
 */
export function resolveSpawnTarget(
  options: {
    command: string;
    sandbox?: { network: boolean };
    workspace: string;
    cwd: string;
  },
  probe: (workspace: string) => boolean = isNamespaceSandboxAvailable,
): SpawnTarget {
  // Non-login shell for the same reason as the bubblewrap path above.
  const plain: SpawnTarget = { kind: 'bash', bin: '/bin/bash', args: ['-c', options.command] };
  if (!options.sandbox) return plain;
  const args = buildBwrapArgs({
    workspace: options.workspace,
    cwd: options.cwd,
    network: options.sandbox.network,
  });
  // Replace the placeholder command with the real one.
  const commandIndex = args.indexOf('PLACEHOLDER_COMMAND');
  args[commandIndex] = options.command;
  // Vercel functions cannot run bubblewrap; skip the probe outright instead
  // of spending its timeout on every cold instance.
  if (isVercelDeployment() || !probe(options.workspace)) {
    return {
      ...plain,
      warning:
        'Sandbox requested (forge.json sandbox.mode = "namespace") but bubblewrap is unavailable on this host; the command ran with the software sandbox only.',
    };
  }
  return { kind: 'bwrap', bin: BWRAP_BINARY, args };
}
