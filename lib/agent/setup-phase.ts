import { redactText } from '../security/redact';
import { runBash } from '../tools/bash';
import { errorMessage } from '../utils';
import type { AgentEvent } from './types';

/** Runs forge.json sandbox.setup commands unsandboxed before the agent loop. */
export async function runSetupPhase(
  commands: readonly string[],
  workspace: string,
  dataDir: string,
  signal: AbortSignal,
  emit: (event: AgentEvent) => void,
  secrets: ReadonlyArray<string> | (() => ReadonlyArray<string>),
  // Rechecked before every command, outside the per-command failure
  // swallow: a changed workspace identity rejects the phase so later
  // setup commands never run in a replacement folder.
  assertWorkspace?: () => void,
): Promise<void> {
  // A getter resolves fresh per use: credentials added while a setup
  // command runs must still mask its echoes and failure messages.
  // Resolutions accumulate as a union so a credential rotated away
  // mid-phase stays masked in later setup output.
  let observedSecrets: string[] = [];
  const resolveSecrets = (): ReadonlyArray<string> => {
    let values: unknown;
    try {
      values = typeof secrets === 'function' ? secrets() : secrets;
    } catch {
      values = [];
    }
    const fresh = Array.isArray(values) ? values.filter((value) => typeof value === 'string') : [];
    observedSecrets = [...new Set([...observedSecrets, ...fresh])];
    return observedSecrets;
  };
  for (const command of commands) {
    // An abort landing during an earlier command stops the rest instead
    // of running later setup commands under a dead run signal.
    if (signal.aborted) return;
    assertWorkspace?.();
    // The command line is echoed to the UI twice (before and after the run);
    // a secret pasted into a forge.json setup line must not survive either
    // echo. The raw command still runs, only displayed forms are masked.
    const safeCommand = redactText(command, { secrets: resolveSecrets() });
    emit({ type: 'subagent_log', callId: 'setup', message: `$ ${safeCommand}` });
    try {
      // Setup output reaches subagent_log events and the persisted bash log
      // without passing the tool choke point, so it redacts here like every
      // other runBash call.
      const result = await runBash({
        command,
        workspace,
        dataDir,
        signal,
        timeoutMs: 300_000,
        assertWorkspace,
        secrets: resolveSecrets,
      });
      const freshSecrets = resolveSecrets();
      const summary = [
        `$ ${redactText(command, { secrets: freshSecrets })}`,
        redactText(result.stdout, { secrets: freshSecrets }),
        redactText(result.stderr, { secrets: freshSecrets }),
        `[setup exit code: ${result.exitCode}]`,
      ]
        .filter((part) => part && part.trim())
        .join('\n');
      emit({ type: 'subagent_log', callId: 'setup', message: summary.slice(0, 4000) });
    } catch (error) {
      // runBash now asserts before spawn; a workspace change surfaces here
      // as a command failure, so recheck before reporting it recoverable.
      assertWorkspace?.();
      const message = redactText(errorMessage(error), { secrets: resolveSecrets() });
      emit({
        type: 'subagent_log',
        callId: 'setup',
        message: `Setup command failed (the run continues): ${message}`,
      });
    }
  }
}
