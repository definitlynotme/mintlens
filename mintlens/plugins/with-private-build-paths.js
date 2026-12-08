/**
 * Keeps the build machine's folders out of the native libraries.
 *
 * C++ assertions and log statements embed __FILE__. A library compiled from
 * C:/Users/<name>/project/node_modules/... therefore carries that path, account name included,
 * into every APK built on that machine. Each native module is compiled with -ffile-prefix-map for
 * the project folder, the Gradle home, the temp directory and the user's home, so those strings
 * read /mintlens/..., /gradle/..., /tmp/... and /home/... instead.
 *
 * `npm run scan:secrets -- --apk <file>` (run at the end of every release build) fails if a path
 * of the build machine is still inside the APK.
 */
const { withProjectBuildGradle } = require('expo/config-plugins')

const MARKER = '// @mintlens-private-build-paths'
const SNIPPET = `
${MARKER}
def mintlensPrefixMaps = [
  [rootDir.parentFile, "/mintlens"],
  [gradle.gradleUserHomeDir, "/gradle"],
  [new File(System.getProperty("java.io.tmpdir")), "/tmp"],
  [new File(System.getProperty("user.home")), "/home"],
].collect { entry -> [entry[0].absolutePath.replace("\\\\", "/"), entry[1]] }
 .findAll { entry -> entry[0].length() > 3 && !entry[0].contains(" ") }
 .collect { entry -> "-ffile-prefix-map=" + entry[0] + "=" + entry[1] }
subprojects { sub ->
  sub.afterEvaluate {
    def androidExt = sub.extensions.findByName("android")
    if (androidExt != null && androidExt.hasProperty("defaultConfig")) {
      androidExt.defaultConfig.externalNativeBuild.cmake {
        cFlags(*mintlensPrefixMaps)
        cppFlags(*mintlensPrefixMaps)
      }
    }
  }
}
`

module.exports = function withPrivateBuildPaths(config) {
  return withProjectBuildGradle(config, (cfg) => {
    if (!cfg.modResults.contents.includes(MARKER)) {
      cfg.modResults.contents = cfg.modResults.contents.replace(
        'apply plugin: "expo-root-project"',
        `${SNIPPET}\napply plugin: "expo-root-project"`,
      )
    }
    return cfg
  })
}
