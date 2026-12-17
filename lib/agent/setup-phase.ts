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
  secrets: ReadonlyArray<string>,
): Promise<void> {
  for (const command of commands) {
    // An abort landing during an earlier command stops the rest instead
    // of running later setup commands under a dead run signal.
    if (signal.aborted) return;
    // The command line is echoed to the UI twice (before and after the run);
    // a secret pasted into a forge.json setup line must not survive either
    // echo. The raw command still runs, only displayed forms are masked.
    const safeCommand = redactText(command, { secrets });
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
        secrets,
      });
      const summary = [
        `$ ${safeCommand}`,
        result.stdout,
        result.stderr,
        `[setup exit code: ${result.exitCode}]`,
      ]
        .filter((part) => part && part.trim())
        .join('\n');
      emit({ type: 'subagent_log', callId: 'setup', message: summary.slice(0, 4000) });
    } catch (error) {
      const message = errorMessage(error);
      emit({
        type: 'subagent_log',
        callId: 'setup',
        message: `Setup command failed (the run continues): ${message}`,
      });
    }
  }
}
