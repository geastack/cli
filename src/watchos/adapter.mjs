import { nativeScriptBuildEnv } from '../build-config.mjs'
import { spawnSync } from 'node:child_process'

import { CliError, ExitCode, fail } from '../errors.mjs'
import { appleChildEnv, appleTargetScript } from '../macos/adapter.mjs'
import { formatCommand } from '../run.mjs'

// The watch-only SwiftUI shell in @geastack/apple builds a simulator or device
// .app and, for `gea run`, installs and launches it. A device run goes through
// the paired iPhone and needs GEA_WATCHOS_DEVICE_ID; the script says so.
export function runWatchos({ app, env, dryRun = false, stdout, mode = '', run = false }) {
  const destination = mode || 'simulator'
  if (destination !== 'simulator' && destination !== 'device') {
    fail(`--mode ${mode} is not a valid destination for watchOS; expected simulator or device.`, ExitCode.usage)
  }
  const { script, require } = appleTargetScript(app, 'watchos', 'build-watchos.sh', env)
  const childEnv = appleChildEnv(app, nativeScriptBuildEnv(app, 'watchos', env, { dryRun }), require)
  if (!run && childEnv.GEA_WATCHOS_SKIP_LAUNCH === undefined) childEnv.GEA_WATCHOS_SKIP_LAUNCH = '1'
  if (dryRun) {
    stdout(formatCommand(['bash', script, app.id, destination]))
    return 0
  }
  const result = spawnSync('bash', [script, app.id, destination], { cwd: app.root, env: childEnv, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new CliError(`watchOS build failed (${result.status ?? 1}).`, ExitCode.deployFailed)
  return 0
}
