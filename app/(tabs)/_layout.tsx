import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons'
import { Tabs } from 'expo-router'
import { useEffect, useState } from 'react'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { supabase } from '../../lib/supabase'
import { currentUser } from '../../services/authService'
import { useLanguage } from '../../lib/i18n'
import { isSupervisorPlus } from '../../lib/roles'

export default function TabsLayout() {
  // 2026-12-08: tab names follow the app's language. They were English on
  // every phone, so a Spanish-speaking crew saw Home / Jobs / Me on the one
  // strip of words that is on screen all day.
  const { t } = useLanguage()
  const [isManager, setIsManager] = useState(false)
  const [isSupervisor, setIsSupervisor] = useState(false)
  const [isWarehouse, setIsWarehouse] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    let active = true
    async function loadRole() {
      const user = await currentUser()
      if (!user) {
        if (active) setLoaded(true)
        return
      }
      const { data: prof, error } = await supabase
        .from('profiles')
        .select('role')
        .eq('id', user.id)
        .maybeSingle()
      // A failed read (no signal) used to hide the manager and warehouse tabs.
      // Fall back to the role this phone last saw for this person (2026-12-07);
      // the database still enforces what each screen may load.
      const cacheKey = `tabRole:${user.id}`
      let role: string | null = prof?.role ?? null
      if (error) role = await AsyncStorage.getItem(cacheKey).catch(() => null)
      else if (role) AsyncStorage.setItem(cacheKey, role).catch(() => {})
      if (!active) return
      setIsManager(isSupervisorPlus(String(role)))
      setIsSupervisor(String(role) === 'supervisor')
      setIsWarehouse(String(role) === 'warehouse')
      setLoaded(true)
    }
    loadRole()
    // Re-check on auth state changes so the tab strip updates if the user
    // signs out + back in as a different role on the same device.
    const { data: sub } = supabase.auth.onAuthStateChange(() => {
      loadRole()
    })
    return () => {
      active = false
      sub.subscription.unsubscribe()
    }
  }, [])

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: '#19B6D2',
        tabBarInactiveTintColor: '#94A3B8',
        tabBarStyle: {
          backgroundColor: '#FFFFFF',
          borderTopColor: '#E2E8F0',
          height: 88,
          paddingTop: 8,
          paddingBottom: 20,
        },
        tabBarLabelStyle: {
          fontSize: 13,
          fontWeight: '700',
        },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: t('home'),
          tabBarIcon: ({ color, size }) => (
            <Ionicons name="home-outline" size={size} color={color} />
          ),
        }}
      />
      <Tabs.Screen
        name="jobs"
        options={{
          title: t('tabJobs'),
          tabBarIcon: ({ color, size }) => (
            <MaterialCommunityIcons name="briefcase-outline" size={size} color={color} />
          ),
        }}
      />
      <Tabs.Screen
        name="warehouse"
        options={{
          title: t('tabWarehouse'),
          tabBarIcon: ({ color, size }) => (
            <MaterialCommunityIcons name="warehouse" size={size} color={color} />
          ),
          href: loaded && isWarehouse ? undefined : null,
        }}
      />
      <Tabs.Screen
        name="explore"
        options={{
          title: isSupervisor ? t('tabSupervise') : t('manager'),
          tabBarIcon: ({ color, size }) => (
            <MaterialCommunityIcons name="account-group-outline" size={size} color={color} />
          ),
          // Hide the Manager tab entirely for workers + contractors so they
          // don't tap it expecting something useful and land on a "no
          // permission" screen. Default to hidden until the role load
          // completes — flashing the tab on then off is worse UX.
          href: loaded && isManager ? undefined : null,
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          title: t('tabMe'),
          tabBarIcon: ({ color, size }) => (
            <Ionicons name="person-circle-outline" size={size} color={color} />
          ),
        }}
      />
    </Tabs>
  )
}
