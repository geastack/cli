import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import { nativeScriptBuildEnv } from '../build-config.mjs'
import { CliError, ExitCode, fail } from '../errors.mjs'
import { formatCommand } from '../run.mjs'

export function runAndroid({ app, env, dryRun, stdout, serial, run }) {
  const require = createRequire(path.join(app.root, 'package.json'))
  let root = env.GEA_ANDROID_ROOT
  if (!root) {
    try {
      root = path.dirname(require.resolve('@geastack/android/package.json'))
    } catch {
      fail('Install @geastack/android or set GEA_ANDROID_ROOT to its source directory.', ExitCode.missingDependency)
    }
  }
  const script = path.resolve(root, 'targets/android/build-android.sh')
  if (!existsSync(script)) fail(`Android build script missing: ${script}`, ExitCode.missingDependency)
  const args = [script, app.id, run ? 'device' : 'build']
  if (serial) args.push('--serial', serial)
  if (dryRun) {
    stdout(formatCommand(['bash', ...args]))
    return 0
  }
  const childEnv = nativeScriptBuildEnv(app, 'android', env, { dryRun })
  const result = spawnSync('bash', args, { cwd: app.root, env: childEnv, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new CliError(`Android build or deployment failed (${result.status ?? 1}).`, ExitCode.deployFailed)
  return 0
}
