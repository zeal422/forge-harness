/**
 * Next.js server startup hook. Runs once per server process; used for probes
 * that must surface at boot instead of waiting for the first failing request.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { getBootId, isVercelDeployment } = await import('./lib/deploy-target');
  if (isVercelDeployment()) {
    // Boot diagnostic must reach function logs even when the store probe below fails.
    // eslint-disable-next-line no-console
    console.info(`[forge] boot instance ${getBootId()}`);
  }
  try {
    const { getStore } = await import('./lib/db/store');
    const stranded = getStore().countStrandedV2Credentials();
    if (stranded > 0) {
      console.error('');
      console.error(
        `[forge] ${stranded} provider credential(s) were sealed with FORGE_SECRET_KEY, which is not set now.`,
      );
      console.error(
        '[forge] They cannot be decrypted until the same secret returns or you rotate them:',
      );
      console.error(
        '[forge]   FORGE_PREVIOUS_SECRET_KEY=<old> FORGE_SECRET_KEY=<new> bun run credentials:rotate',
      );
      console.error('');
    }
  } catch {
    // A boot probe must never block startup.
  }
}
