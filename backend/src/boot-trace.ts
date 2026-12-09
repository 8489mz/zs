// Emit an immediate unbuffered startup marker in desktop/Electron runs before
// heavy NestJS/module imports execute, so backend.log always distinguishes an
// OS/antivirus process block from slow module loading or migration stalls.
if (process.env.IS_ELECTRON === 'true') {
  try {
    process.stdout.write(`[Backend] Node runtime entered (pid=${process.pid}) at ${new Date().toISOString()}\n`);
  } catch {
    // Non-fatal if stdout pipe is unavailable
  }
}
