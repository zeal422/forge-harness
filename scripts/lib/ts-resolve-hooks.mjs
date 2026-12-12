/**
 * Node resolve hooks so standalone CLIs can import the project's TypeScript
 * sources directly. Next.js and vitest resolve extensionless relative imports
 * natively; plain node ESM does not, so without these hooks every lib module
 * would need .ts extensions churned through the codebase.
 */
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (
      (error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'ERR_UNSUPPORTED_DIR_IMPORT') &&
      (specifier.startsWith('./') || specifier.startsWith('../'))
    ) {
      for (const candidate of [`${specifier}.ts`, `${specifier}.tsx`, `${specifier}/index.ts`]) {
        try {
          return await nextResolve(candidate, context);
        } catch {
          // Try the next extension candidate.
        }
      }
    }
    throw error;
  }
}
