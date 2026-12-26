import { readFileSync } from 'node:fs'
import { createFixture } from './helpers/fixture.mjs'
import { createContext } from '../src/context.mjs'
import { parseArgs } from '../src/args.mjs'
import { normalizeApp } from '../src/manifest.mjs'
import { prepareEsp32Build } from '../src/esp32/build.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { renderBuildCmake, resolveBuildConfig } from '../src/build-config.mjs'
import { applyClocks, verifyClocks } from '../src/esp32/overclock.mjs'
import { Sdkconfig } from '../src/esp32/sdkconfig.mjs'

const board = 'esp32-s3-touch-amoled-2.06'
const targetsRoot = path.join(import.meta.dirname, 'fixtures/overclock')
const ctx = { boardsConfig: path.join(targetsRoot, 'boards.json') }
const fast = { cpu: 240, psram: 120, flash: 120, display: 80 }
const stock = { ...fast, flash: 80, psram: 80 }

function resolve(boardName, setting, platformSetting, id = board) {
  const esp32 = { overclock: platformSetting, boards: { [id]: { overclock: setting } } }
  const app = { root: targetsRoot, manifest: { targets: { esp32 } } }
  return resolveBuildConfig({ app, platform: 'esp32', board: id, targetsRoot, boardContext: { ctx, boardName } }).overclock
}

test('board alias, platform and app board precedence includes explicit false', () => {
  assert.equal(resolve('absent'), undefined)
  assert.deepEqual(resolve('bench'), { enabled: true, status: 'tested', origin: 'boards.json.bench.overclock', clockSpeeds: fast })
  assert.deepEqual(resolve('manual')?.clockSpeeds, fast)
  assert.deepEqual(resolve('stock', true)?.clockSpeeds, fast)
  assert.deepEqual(resolve('bench', undefined, false)?.clockSpeeds, stock)
  assert.deepEqual(resolve('bench', false, true)?.clockSpeeds, stock)
  assert.equal(resolve('bench', false)?.enabled, false)
  assert.deepEqual(resolve('bench', { clockSpeeds: { cpu: 240 } })?.clockSpeeds, stock)
  assert.deepEqual(resolve('stock', { clockSpeeds: fast })?.clockSpeeds, fast)
})

test('invalid inputs, unsupported targets and untested clock pairs fail before building', () => {
  for (const setting of [null, 1, 'true', {}, { clockSpeeds: {} }, { clockSpeeds: { psram: '120' } },
    { clockSpeeds: { cpu: 320 } }, { clockSpeeds: { display: 100 } }, { clockSpeeds: { PSRAM: 120 } },
    { clockSpeeds: { psram: 120 } }, { clockSpeeds: { flash: 120 } }])
    assert.throws(() => resolve('bench', setting), /overclock/)
  assert.throws(() => resolve('bench', true, undefined, 'unknown'), /no tested/)
})

test('clock policy selects one speed per bus, HPM and calibration and is idempotent', () => {
  const cfg = new Sdkconfig('', '')
  applyClocks(cfg, resolve('stock'))
  assert.match(cfg.text, /^CONFIG_SPIRAM_SPEED_80M=y$/m)
  applyClocks(cfg, resolve('bench'))
  for (const key of ['ESP_DEFAULT_CPU_FREQ_MHZ_240', 'SPIRAM_SPEED_120M', 'ESPTOOLPY_FLASHFREQ_120M',
    'SPI_FLASH_HPM_ENA', 'SPI_FLASH_HPM_DC_DISABLE', 'IDF_EXPERIMENTAL_FEATURES', 'SPIRAM_TIMING_TUNING_POINT_VIA_TEMPERATURE_SENSOR'])
    assert.ok(cfg.text.includes('CONFIG_' + key + '=y\n'), key)
  assert.doesNotMatch(cfg.text, /(?:SPIRAM_SPEED|ESPTOOLPY_FLASHFREQ)_80M=y/)
  const before = cfg.text
  applyClocks(cfg, resolve('bench'))
  assert.equal(cfg.text, before)
  cfg.appDefaults = 'CONFIG_SPIRAM_SPEED_80M=y'
  assert.throws(() => applyClocks(cfg, resolve('bench')), /conflicts/)
})

test('effective settings reach the display and a mismatched IDF build cannot flash', () => {
  const resolved = resolveBuildConfig({
    app: { root: targetsRoot, manifest: {} }, platform: 'esp32', board, targetsRoot,
    boardContext: { ctx, boardName: 'bench' }
  })
  assert.match(renderBuildCmake(resolved), /set\(GEA_CUSTOM_QSPI_PCLK_HZ 80000000\)/)
  const plan = resolved.overclock
  assert.ok(plan)
  const settings = [
    'ESPTOOLPY_FLASHMODE_QIO=y', 'SPIRAM_MODE_OCT=y', 'ESP_DEFAULT_CPU_FREQ_MHZ=240', 'SPIRAM_SPEED=120',
    'ESPTOOLPY_FLASHFREQ_120M=y', 'SPIRAM_TIMING_TUNING_POINT_VIA_TEMPERATURE_SENSOR=y', 'SPI_FLASH_HPM_ON=y'
  ].map(key => 'CONFIG_' + key).join('\n')
  verifyClocks(settings, plan)
  assert.throws(() => verifyClocks(settings.replace('SPEED=120', 'SPEED=80'), plan), /CONFIG_SPIRAM_SPEED=120/)
})

test('changing aliases and removing overclock clears generated IDF settings in the same build directory', t => {
  const fixture = createFixture(t)
  const context = {
    ...createContext(parseArgs([]), {}, fixture.appDir), ...ctx, targetsRoot, chipsPackageDir: ''
  }
  const app = normalizeApp(fixture.appDir, JSON.parse(readFileSync(path.join(fixture.appDir, 'package.json'), 'utf8')))
  function prepare(boardName) {
    const selection = { target: board, targetDir: fixture.esp32Target, boardName, flashMode: 'qio' }
    const prepared = prepareEsp32Build({ ctx: context, selection, app, env: { HOME: fixture.root }, dryRun: true })
    return readFileSync(prepared.sdkconfigFile, 'utf8')
  }
  const fastConfig = prepare('bench')
  assert.match(fastConfig, /CONFIG_SPI_FLASH_HPM_ENA=y/)
  assert.equal(prepare('bench'), fastConfig)
  const stockConfig = prepare('stock')
  assert.match(stockConfig, /CONFIG_SPIRAM_SPEED_80M=y/)
  assert.doesNotMatch(stockConfig, /CONFIG_SPI_FLASH_HPM_ENA=y/)
  assert.equal(prepare('manual'), fastConfig)
  assert.doesNotMatch(prepare('absent'), /CONFIG_SPIRAM_SPEED_120M=y|CONFIG_SPI_FLASH_HPM_ENA=y/)
})

const catalogRoot = process.env.GEA_TEST_TARGETS_ROOT
test('every shipping board resolves its stock and documented clock combinations', {
  skip: !catalogRoot && 'Set GEA_TEST_TARGETS_ROOT to run the full catalog check'
}, () => {
  assert.ok(catalogRoot)
  const registry = JSON.parse(readFileSync(path.join(catalogRoot, 'targets.json'), 'utf8'))
  const catalog = JSON.parse(readFileSync(path.join(catalogRoot, 'build-config.json'), 'utf8'))
  for (const [id, entry] of Object.entries(registry)) {
    const platform = entry.appPlatform
    const profile = entry.clockProfile ? catalog.clockProfiles[entry.clockProfile] : catalog.boards[id]?.overclock
    assert.ok(profile, id)
    function run(value) {
      const app = { root: catalogRoot, manifest: { targets: { [platform]: { overclock: value } } } }
      return resolveBuildConfig({ app, platform, board: id, targetsRoot: catalogRoot })
    }
    const normal = run(false)
    assert.equal(normal.overclock?.status, 'stock', id)
    assert.deepEqual(normal.overclock?.clockSpeeds, profile.defaults, id)
    if (platform === 'rp2350') {
      assert.equal(run().overclock?.status, 'stock', id)
      assert.deepEqual(run().defines, normal.defines, id)
      assert.equal(run(true).overclock?.status, 'legacy', id)
      assert.ok(normal.defines.includes('GEA_RP2350_SYS_CLOCK_KHZ=150000'))
      assert.ok(!normal.defines.some(d => d.startsWith('GEA_RP2350_VREG_VOLTAGE=')))
      const fast = run({ clockSpeeds: { cpu: 300 } })
      assert.ok(fast.defines.includes('GEA_RP2350_SYS_CLOCK_KHZ=300000'))
      assert.ok(fast.defines.includes('GEA_RP2350_VREG_VOLTAGE=VREG_VOLTAGE_1_20'))
      assert.doesNotMatch(renderBuildCmake(fast), /QSPI_PCLK/)
      assert.throws(() => run({ clockSpeeds: { flash: 120 } }), /unsupported flash/)
      continue
    }
    assert.equal(run().overclock, undefined, id)
    if (profile.tested) assert.equal(run(true).overclock?.status, 'tested')
    else assert.throws(() => run(true), /no tested/, id)
    const definition = entry.definition ? JSON.parse(readFileSync(path.join(catalogRoot, entry.definition), 'utf8')) : {}
    const v3 = definition.chipRevision === 3
    if (entry.idfTarget === 'esp32p4') {
      assert.equal(profile.defaults.cpu, definition.cpuFreq ?? (v3 ? 400 : 360), id)
      if (!v3) assert.throws(() => run({ clockSpeeds: { psram: 250 } }), /unsupported psram/, id)
    }
    for (const delta of [{}, ...profile.experimental ?? []]) {
      const clockSpeeds = { ...profile.defaults, ...delta }
      const result = run({ clockSpeeds })
      assert.equal(result.overclock?.status, Object.keys(delta).length ? 'experimental' : 'stock', id)
      const config = new Sdkconfig('', '')
      applyClocks(config, result.overclock)
      for (const key of ['ESP_DEFAULT_CPU_FREQ_MHZ_' + clockSpeeds.cpu,
        'SPIRAM_SPEED_' + clockSpeeds.psram + 'M', 'ESPTOOLPY_FLASHFREQ_' + clockSpeeds.flash + 'M'])
        assert.ok(config.text.includes('CONFIG_' + key + '=y\n'), id + ' ' + key)
      if (entry.idfTarget !== 'esp32s3') assert.doesNotMatch(config.text, /SPI_FLASH_HPM|SPIRAM_TIMING/)
    }
  }
})

test('a 320 MHz board reports its own clock and builds on the ESP-IDF 360 MHz setting', {
  skip: !catalogRoot && 'Set GEA_TEST_TARGETS_ROOT to run the full catalog check'
}, t => {
  const id = 'esp32-p4-viewe-uep4s070h1024v600c-wba'
  const entry = JSON.parse(readFileSync(path.join(catalogRoot, 'targets.json'), 'utf8'))[id]
  const fixture = createFixture(t)
  const context = {
    ...createContext(parseArgs([]), {}, fixture.appDir), ...ctx, targetsRoot: catalogRoot,
    chipsPackageDir: path.join(import.meta.dirname, '../../core/packages/chips')
  }
  const pkg = JSON.parse(readFileSync(path.join(fixture.appDir, 'package.json'), 'utf8'))
  pkg.gea = { ...pkg.gea, targets: { ...pkg.gea?.targets, esp32: { overclock: false } } }
  const app = normalizeApp(fixture.appDir, pkg)
  assert.equal(resolveBuildConfig({ app, platform: 'esp32', board: id, targetsRoot: catalogRoot }).overclock?.clockSpeeds.cpu, 320)
  const prepared = prepareEsp32Build({
    ctx: context, app, env: { HOME: fixture.root }, dryRun: true,
    selection: { target: id, targetDir: path.join(catalogRoot, entry.targetPath), targetDefinition: path.join(catalogRoot, entry.definition), idfTarget: entry.idfTarget }
  })
  const sdkconfig = readFileSync(prepared.sdkconfigFile, 'utf8')
  assert.match(sdkconfig, /^CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_360=y$/m)
  assert.doesNotMatch(sdkconfig, /^CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_320=y$/m)
  // What ESP-IDF writes back has to pass the check after the build.
  verifyClocks(sdkconfig + '\nCONFIG_ESP_DEFAULT_CPU_FREQ_MHZ=360\nCONFIG_SPIRAM_SPEED=200\n', prepared.overclock)
})

test('RP2350 board aliases, explicit app overrides and reserved defines', {
  skip: !catalogRoot && 'Set GEA_TEST_TARGETS_ROOT to run the full catalog check'
}, () => {
  const id = 'rp2350-tufty-2350'
  function run(boardName, overclock, defines) {
    const rp2350 = { boards: { [id]: { overclock } } }
    const app = { root: targetsRoot, defines, manifest: { targets: { rp2350 } } }
    return resolveBuildConfig({ platform: 'rp2350', board: id, app, targetsRoot: catalogRoot, boardContext: { ctx, boardName } })
  }
  assert.equal(run('tufty-stock').overclock?.clockSpeeds.cpu, 150)
  assert.equal(run('tufty-fast', false).overclock?.clockSpeeds.cpu, 150)
  assert.equal(run('tufty-stock', true).overclock?.clockSpeeds.cpu, 300)
  assert.throws(() => run('tufty-stock', { clockSpeeds: { cpu: 400 } }), /unsupported cpu/)
  for (const name of ['GEA_RP2350_SYS_CLOCK_KHZ', 'GEA_RP2350_VREG_VOLTAGE'])
    assert.throws(() => run('tufty-fast', undefined, [name + '=1']), /controlled by overclock/)
})
