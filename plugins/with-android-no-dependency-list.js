// Expo config plugin: keep the list of dependencies, which the Android build
// tools encrypt for Google, out of the APK. Play's AAB keeps it.

const { withAppBuildGradle } = require('expo/config-plugins')

const LINE = 'android.dependenciesInfo.includeInApk = false'

module.exports = function withAndroidNoDependencyList (config) {
  return withAppBuildGradle(config, (cfg) => {
    if (!cfg.modResults.contents.includes(LINE)) cfg.modResults.contents += '\n' + LINE + '\n'
    return cfg
  })
}
