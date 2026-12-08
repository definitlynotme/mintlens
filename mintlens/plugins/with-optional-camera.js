/**
 * The QR scanner is one way into an X-Ray, not a requirement: pasting, searching and the
 * share sheet all work without a camera. Asking for the CAMERA permission makes Android
 * assume the hardware is mandatory, which would hide the app from camera-less devices in
 * store listings. Declare the feature as optional instead.
 */
const { withAndroidManifest } = require('expo/config-plugins')

const FEATURES = ['android.hardware.camera', 'android.hardware.camera.autofocus']

module.exports = function withOptionalCamera(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults.manifest
    const declared = (manifest['uses-feature'] ?? []).filter((item) => !FEATURES.includes(item.$?.['android:name']))
    manifest['uses-feature'] = [
      ...declared,
      ...FEATURES.map((name) => ({ $: { 'android:name': name, 'android:required': 'false' } })),
    ]
    return cfg
  })
}
