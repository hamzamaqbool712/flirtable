// Hostinger-compatible entrypoint. Run the one known pending, non-destructive
// migration before loading the Express application, then start the server.
console.log('Flirra production backend entry: server.js -> server-build/server.js');
import('./server-migrations.js')
  .then(({ applyPendingRuntimeMigrations }) => applyPendingRuntimeMigrations())
  .then(() => import('./server-build/server.js'))
  .catch((error) => {
    console.error('Flirra backend failed to start:', error instanceof Error ? error.message : 'startup error');
    process.exitCode = 1;
  });
