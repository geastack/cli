import { CliError, ExitCode } from '../errors.mjs'

export function applyClocks(config, plan) {
  if (!plan) return
  const { cpu, psram, flash } = plan.clockSpeeds
  if (/^(?:# )?CONFIG_(?:ESP_DEFAULT_CPU_FREQ|SPIRAM_SPEED|ESPTOOLPY_FLASH(?:FREQ|MODE)|SPI_FLASH_HPM|SPIRAM_TIMING)/m.test(config.appDefaults))
    throw new CliError(`${plan.origin} conflicts with clock settings in the app sdkconfig`, ExitCode.usage)

  function choice(prefix, options, selected, suffix = 'M') {
    for (const n of options) {
      const key = 'CONFIG_' + prefix + '_' + n + suffix
      if (n === selected) config.set(key, 'y')
      else config.unset(key)
    }
  }
  choice('ESP_DEFAULT_CPU_FREQ_MHZ', [40, 80, 160, 240, 320, 360, 400], cpu, '')
  if (psram) choice('SPIRAM_SPEED', [20, 26, 40, 80, 100, 120, 200, 250], psram)
  if (flash) choice('ESPTOOLPY_FLASHFREQ', [20, 26, 40, 80, 120], flash)
  if (psram === 120) {
    config.set('CONFIG_IDF_EXPERIMENTAL_FEATURES', 'y')
    config.set('CONFIG_SPIRAM_TIMING_TUNING_POINT_VIA_TEMPERATURE_SENSOR', 'y')
  }
  if (flash === 120) {
    config.unset('CONFIG_SPI_FLASH_HPM_AUTO').unset('CONFIG_SPI_FLASH_HPM_DIS').set('CONFIG_SPI_FLASH_HPM_ENA', 'y')
    config.unset('CONFIG_SPI_FLASH_HPM_DC_AUTO').set('CONFIG_SPI_FLASH_HPM_DC_DISABLE', 'y')
  }
}

// ESP-IDF keeps the boot image header at 80 MHz DIO even for 120 MHz QIO.
// The Kconfig choice flags describe the mode selected after boot.
export function verifyClocks(sdkconfig, plan) {
  const { cpu, psram, flash } = plan.clockSpeeds
  const lines = new Set(sdkconfig.split(/\r?\n/))
  const required = ['ESP_DEFAULT_CPU_FREQ_MHZ=' + cpu]
  if (plan.flashMode) required.push('ESPTOOLPY_FLASHMODE_' + plan.flashMode.toUpperCase() + '=y')
  if (psram) required.push('SPIRAM_SPEED=' + psram)
  if (flash) required.push('ESPTOOLPY_FLASHFREQ_' + flash + 'M=y')
  if (psram === 120) required.push('SPIRAM_MODE_OCT=y', 'SPIRAM_TIMING_TUNING_POINT_VIA_TEMPERATURE_SENSOR=y')
  if (flash === 120) required.push('SPI_FLASH_HPM_ON=y')
  for (const setting of required) {
    if (!lines.has('CONFIG_' + setting)) {
      throw new CliError(`${plan.origin}: ESP-IDF did not apply CONFIG_${setting}`, ExitCode.buildFailed)
    }
  }
}
