// Let Windows PowerShell rebuild its own module path. A path inherited from
// PowerShell 7 can select incompatible Security/Management modules.
export function windowsPowerShellEnv(overrides = {}) {
  const env = { ...process.env, ...overrides };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'psmodulepath') delete env[key];
  }
  return env;
}
