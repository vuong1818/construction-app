// "Location is off" with a way to turn it back on. (2026-12-12)
//
// iOS asks once. After "Don't Allow" every later request answers "denied"
// without showing anything, and our alert had only an OK button: Luis could not
// clock in from 7:23 to 9:58 on 2026-12-11, until he deleted and reinstalled the
// app. Now the alert says what is wrong and opens the right Settings page.

import * as Location from 'expo-location'
import { Alert, Linking } from 'react-native'
import { t, type LanguageCode } from './i18n'

export async function alertLocationDenied(language: LanguageCode, action: 'in' | 'out' | 'trip'): Promise<void> {
  const why = action === 'in' ? 'allowLocationToClockIn' : action === 'out' ? 'allowLocationToClockOut' : 'allowLocationForTrip'
  // Location switched off for the whole phone reads as "denied" too, but that
  // switch is not on this app's own Settings page. Unknown counts as on.
  const phoneOn = await Location.hasServicesEnabledAsync().catch(() => true)
  Alert.alert(
    t(language, 'locationRequired'),
    `${t(language, why)}\n\n${t(language, phoneOn ? 'locationHowApp' : 'locationHowPhone')}`,
    [
      { text: t(language, 'cancel'), style: 'cancel' },
      { text: t(language, 'openSettings'), onPress: () => { Linking.openSettings().catch(() => {}) } },
    ],
  )
}
