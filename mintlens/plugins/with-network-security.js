/**
 * Network security policy for release builds.
 *
 * MintLens only ever talks to HTTPS endpoints, with one exception: a self-hosted or
 * local MintLens API reached over the loopback interface (`adb reverse tcp:8787 tcp:8787`
 * or the emulator's host alias). Settings → "Custom endpoint" accepts exactly those
 * hosts, so cleartext is permitted for them and for nothing else. Loopback traffic never
 * leaves the device.
 *
 * Debug variants keep cleartext open so Metro works over a LAN address.
 */
const fs = require('fs')
const path = require('path')
const { AndroidConfig, withAndroidManifest, withDangerousMod } = require('expo/config-plugins')

const FILE = 'network_security_config.xml'

const RELEASE_POLICY = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="false" />
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="false">localhost</domain>
        <domain includeSubdomains="false">127.0.0.1</domain>
        <domain includeSubdomains="false">10.0.2.2</domain>
    </domain-config>
</network-security-config>
`

const DEBUG_POLICY = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="true" />
</network-security-config>
`

function writePolicy(projectRoot, variant, contents) {
  const dir = path.join(projectRoot, 'android', 'app', 'src', variant, 'res', 'xml')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, FILE), contents)
}

module.exports = function withNetworkSecurity(config) {
  config = withDangerousMod(config, [
    'android',
    (cfg) => {
      const root = cfg.modRequest.projectRoot
      writePolicy(root, 'main', RELEASE_POLICY)
      writePolicy(root, 'debug', DEBUG_POLICY)
      writePolicy(root, 'debugOptimized', DEBUG_POLICY)
      return cfg
    },
  ])

  return withAndroidManifest(config, (cfg) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(cfg.modResults)
    application.$['android:networkSecurityConfig'] = '@xml/network_security_config'
    return cfg
  })
}
