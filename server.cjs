// Hostinger-compatible CommonJS entrypoint.
// Hostinger requires the entry file synchronously; the compiled backend remains ESM.
console.log('Flirra production backend entry: server.cjs -> dist/src/server.js');
import('./dist/src/server.js').catch((error) => {
  console.error('Flirra backend failed to start:', error);
  process.exitCode = 1;
});
