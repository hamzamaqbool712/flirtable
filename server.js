// Hostinger-compatible entrypoint. Keep this file free of top-level await;
// Hostinger's launcher loads the entry synchronously.
console.log('Flirra production backend entry: server.js -> server-build/server.js');
import('./server-build/server.js').catch((error) => {
  console.error('Flirra backend failed to start:', error);
  process.exitCode = 1;
});
