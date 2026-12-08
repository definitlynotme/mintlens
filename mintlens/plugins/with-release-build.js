/**
 * Release build settings.
 *
 * 1. Signing. Release builds are signed with the MintLens release key instead of the
 *    Android debug key (the Solana dApp Store rejects debug-signed APKs). The keystore and
 *    its passwords never live in the repository. They are read at build time from
 *    environment variables or from the user-level ~/.gradle/gradle.properties:
 *
 *      MINTLENS_KEYSTORE_PATH       absolute path to the .jks file (kept outside the repo)
 *      MINTLENS_KEYSTORE_PASSWORD
 *      MINTLENS_KEY_ALIAS
 *      MINTLENS_KEY_PASSWORD
 *
 * 2. Size. Release ABIs are limited to arm64-v8a (Seeker and other phones) and x86_64
 *    (emulators), and native libraries are stored compressed, which halves the download.
 *
 * 3. No R8. The Android Gradle Plugin 9 applies keep rules strictly, and Room's published
 *    rule no longer preserves the constructor WorkManager instantiates by reflection, so a
 *    minified build crashes on launch. Java and Kotlin are a few megabytes of a mostly
 *    native APK: shipping them unminified keeps the release identical to the build that
 *    was tested, for a size difference nobody will notice.
 */
const { withAppBuildGradle, withGradleProperties } = require('expo/config-plugins')

const MARKER = '// @mintlens-release-signing'

const RELEASE_SIGNING_CONFIG = `
        ${MARKER}
        release {
            def mintlensProp = { String name -> System.getenv(name) ?: project.findProperty(name) }
            def mintlensStore = mintlensProp('MINTLENS_KEYSTORE_PATH')
            if (mintlensStore) {
                storeFile file(mintlensStore)
                storePassword mintlensProp('MINTLENS_KEYSTORE_PASSWORD')
                keyAlias mintlensProp('MINTLENS_KEY_ALIAS')
                keyPassword mintlensProp('MINTLENS_KEY_PASSWORD')
            }
        }`

module.exports = function withReleaseBuild(config) {
  config = withAppBuildGradle(config, (cfg) => {
    let contents = cfg.modResults.contents
    if (!contents.includes(MARKER)) {
      const debugBlock = /(signingConfigs\s*\{\s*debug\s*\{[^}]*\})/
      if (!debugBlock.test(contents)) {
        throw new Error('with-release-build: could not find the debug signing config in app/build.gradle')
      }
      contents = contents.replace(debugBlock, `$1${RELEASE_SIGNING_CONFIG}`)

      const releaseType = /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)signingConfig signingConfigs\.debug/
      if (!releaseType.test(contents)) {
        throw new Error('with-release-build: could not find the release build type in app/build.gradle')
      }
      contents = contents.replace(releaseType, '$1signingConfig signingConfigs.release')
    }
    cfg.modResults.contents = contents
    return cfg
  })

  config = withGradleProperties(config, (cfg) => {
    const set = (key, value) => {
      const existing = cfg.modResults.find((item) => item.type === 'property' && item.key === key)
      if (existing) existing.value = value
      else cfg.modResults.push({ type: 'property', key, value })
    }
    set('reactNativeArchitectures', 'arm64-v8a,x86_64')
    set('expo.useLegacyPackaging', 'true')
    set('android.enableMinifyInReleaseBuilds', 'false')
    set('org.gradle.jvmargs', '-Xmx4096m -XX:MaxMetaspaceSize=1024m')
    return cfg
  })

  return config
}
