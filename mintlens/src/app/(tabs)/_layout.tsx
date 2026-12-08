import Ionicons from '@expo/vector-icons/Ionicons'
import { Tabs } from 'expo-router/js-tabs'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import type { IconName } from '@/components/ui'
import { colors, font } from '@/lib/theme'

const TABS: readonly { name: string; title: string; icon: IconName; iconActive: IconName }[] = [
  { name: 'index', title: 'Lens', icon: 'scan-circle-outline', iconActive: 'scan-circle' },
  { name: 'radar', title: 'Radar', icon: 'pulse-outline', iconActive: 'pulse' },
  { name: 'alerts', title: 'Watchdogs', icon: 'notifications-outline', iconActive: 'notifications' },
  { name: 'me', title: 'Me', icon: 'person-circle-outline', iconActive: 'person-circle' },
]

export default function TabsLayout() {
  const insets = useSafeAreaInsets()
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        sceneStyle: { backgroundColor: colors.bg },
        tabBarActiveTintColor: colors.mint,
        tabBarHideOnKeyboard: true,
        tabBarInactiveTintColor: colors.textMuted,
        tabBarLabelStyle: { fontFamily: font.semibold, fontSize: 11 },
        tabBarStyle: {
          backgroundColor: colors.bgElevated,
          borderTopColor: colors.border,
          borderTopWidth: 1,
          height: 58 + insets.bottom,
          paddingTop: 6,
        },
      }}
    >
      {TABS.map((tab) => (
        <Tabs.Screen
          key={tab.name}
          name={tab.name}
          options={{
            tabBarIcon: ({ color, focused }) => (
              <Ionicons color={color as string} name={focused ? tab.iconActive : tab.icon} size={25} />
            ),
            title: tab.title,
          }}
        />
      ))}
    </Tabs>
  )
}
