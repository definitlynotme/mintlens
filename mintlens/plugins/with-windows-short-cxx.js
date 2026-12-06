const { withProjectBuildGradle, withAppBuildGradle } = require('expo/config-plugins')

const SUBPROJECTS_MARKER = '// @mintlens-windows-short-cxx'
const SUBPROJECTS_SNIPPET = `
${SUBPROJECTS_MARKER}
if (System.getProperty("os.name").toLowerCase().contains("windows")) {
  subprojects { sub ->
    sub.afterEvaluate {
      def androidExt = sub.extensions.findByName("android")
      if (androidExt != null && androidExt.hasProperty("externalNativeBuild")) {
        def cmakeExt = androidExt.externalNativeBuild.cmake
        if (cmakeExt != null && cmakeExt.path != null) {
          cmakeExt.buildStagingDirectory = new File(
            System.getProperty("java.io.tmpdir"),
            "mlcxx/" + Integer.toHexString(sub.path.hashCode())
          )
        }
      }
    }
  }
}
`

const APP_CMAKE_MARKER = '// @mintlens-app-short-cxx'

module.exports = function withWindowsShortCxx(config) {
  config = withProjectBuildGradle(config, (cfg) => {
    if (!cfg.modResults.contents.includes(SUBPROJECTS_MARKER)) {
      cfg.modResults.contents = cfg.modResults.contents.replace(
        'apply plugin: "expo-root-project"',
        `${SUBPROJECTS_SNIPPET}\napply plugin: "expo-root-project"`,
      )
    }
    return cfg
  })

  config = withAppBuildGradle(config, (cfg) => {
    if (!cfg.modResults.contents.includes(APP_CMAKE_MARKER)) {
      cfg.modResults.contents = cfg.modResults.contents.replace(
        /buildConfigField "String", "REACT_NATIVE_RELEASE_LEVEL".*\n/,
        (match) =>
          `${match}        ${APP_CMAKE_MARKER}\n` +
          `        if (System.getProperty("os.name").toLowerCase().contains("windows")) {\n` +
          `            externalNativeBuild {\n` +
          `                cmake {\n` +
          `                    arguments "-DCMAKE_OBJECT_PATH_MAX=230"\n` +
          `                }\n` +
          `            }\n` +
          `        }\n`,
      )
      cfg.modResults.contents = cfg.modResults.contents.replace(
        /signingConfigs\s*\{/,
        `if (System.getProperty("os.name").toLowerCase().contains("windows")) {\n` +
          `        externalNativeBuild {\n` +
          `            cmake {\n` +
          `                version = "3.31.6"\n` +
          `                buildStagingDirectory = new File(System.getProperty("java.io.tmpdir"), "mlcxx/a")\n` +
          `            }\n` +
          `        }\n` +
          `    }\n` +
          `    signingConfigs {`,
      )
    }
    return cfg
  })

  return config
}
