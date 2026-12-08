import { MaterialCommunityIcons } from '@expo/vector-icons'
import { useFocusEffect, useRouter } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import {
  ActivityIndicator,
  Image,
  Pressable,
  
  ScrollView,
  Text,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useCompanyLogo } from '../../hooks/useCompanyLogo'
import { useManagerSummary } from '../../hooks/useManagerSummary'
import { useNeedsYou } from '../../hooks/useNeedsYou'
import { useRealtimeRefetch } from '../../hooks/useRealtimeRefetch'
import { useLanguage } from '../../lib/i18n'
import { COLORS } from '../../lib/theme'
import { canFinance, isManagerRole, isOwner, isSupervisorPlus } from '../../lib/roles'
import { supabase } from '../../lib/supabase'
import { fmtLocalDate } from '../../lib/workWeek'

function ManagerCard({
  title,
  subtitle,
  icon,
  iconBg,
  iconColor,
  onPress,
  badge,
}: {
  title: string
  subtitle: string
  icon: keyof typeof MaterialCommunityIcons.glyphMap
  iconBg: string
  iconColor: string
  onPress: () => void
  // A count that wants attention (e.g. time-off requests waiting). Hidden at 0.
  badge?: number
}) {
  return (
    <Pressable
      onPress={onPress}
      style={{
        backgroundColor: COLORS.card,
        borderRadius: 24,
        padding: 18,
        borderWidth: 1,
        borderColor: COLORS.border,
        marginBottom: 14,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <View
          style={{
            width: 62,
            height: 62,
            borderRadius: 20,
            backgroundColor: iconBg,
            justifyContent: 'center',
            alignItems: 'center',
            marginRight: 14,
          }}
        >
          <MaterialCommunityIcons name={icon} size={30} color={iconColor} />
          {badge ? (
            <View style={{ position: 'absolute', top: -6, right: -6, minWidth: 24, height: 24, borderRadius: 12, paddingHorizontal: 6, backgroundColor: COLORS.red, alignItems: 'center', justifyContent: 'center', borderWidth: 2, borderColor: COLORS.card }}>
              <Text style={{ color: COLORS.white, fontSize: 12, fontWeight: '900' }}>{badge > 99 ? '99+' : badge}</Text>
            </View>
          ) : null}
        </View>

        <View style={{ flex: 1 }}>
          <Text
            style={{
              color: COLORS.navy,
              fontSize: 20,
              fontWeight: '800',
              marginBottom: 4,
            }}
          >
            {title}
          </Text>

          <Text
            style={{
              color: COLORS.subtext,
              lineHeight: 20,
            }}
          >
            {subtitle}
          </Text>
        </View>

        <MaterialCommunityIcons
          name="chevron-right"
          size={28}
          color={COLORS.subtext}
        />
      </View>
    </Pressable>
  )
}

export default function ManagerSummaryScreen() {
  const router = useRouter()
  const { logoUrl } = useCompanyLogo()
  const { t } = useLanguage()

  const {
    userRole,
    loading,
    errorMessage,
    refresh,
  } = useManagerSummary()

  // Time-off requests waiting for an answer, for the badge on the Time Off
  // card (2026-12-08). Managers only: RLS shows anyone else just their own
  // requests, which is not a count of anything to do here.
  const canTimeOff = isManagerRole(userRole)
  const [timeOffWaiting, setTimeOffWaiting] = useState(0)
  const loadTimeOff = useCallback(async () => {
    if (!canTimeOff) return
    const { count } = await supabase
      .from('time_off_requests')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'requested')
      .gte('end_date', fmtLocalDate(new Date()))
    setTimeOffWaiting(count ?? 0)
  }, [canTimeOff])
  useEffect(() => { loadTimeOff() }, [loadTimeOff])
  useRealtimeRefetch('time_off_requests', loadTimeOff, undefined, canTimeOff)

  // "Needs you" count, the first thing on this tab (2026-12-08). The same
  // list the Today screen opens with (hooks/useNeedsYou.ts): missed
  // clock-outs, time off, missing reports, materials, overdue tasks, scoped by
  // today_board() so a supervisor counts only their own jobs. Reloaded when
  // the tab comes back into view, so a row dealt with on Today is gone here.
  const canBoard = isSupervisorPlus(userRole)
  const needs = useNeedsYou(canBoard)
  const reloadNeeds = needs.reload
  useFocusEffect(useCallback(() => { if (canBoard) reloadNeeds() }, [canBoard, reloadNeeds]))
  const needsCount = needs.items.length

  if (loading) {
    return (
      <SafeAreaView
        style={{
          flex: 1,
          justifyContent: 'center',
          alignItems: 'center',
          backgroundColor: COLORS.background,
        }}
      >
        <ActivityIndicator size="large" color={COLORS.teal} />
        <Text style={{ marginTop: 12, color: COLORS.text }}>
          {t('loadingManagerDashboard')}
        </Text>
      </SafeAreaView>
    )
  }

  if (errorMessage) {
    return (
      <SafeAreaView
        style={{
          flex: 1,
          justifyContent: 'center',
          alignItems: 'center',
          padding: 24,
          backgroundColor: COLORS.background,
        }}
      >
        <Text style={{ color: COLORS.red, marginBottom: 12, fontWeight: '700' }}>
          {t('error')}
        </Text>

        <Text
          style={{
            color: COLORS.text,
            textAlign: 'center',
            marginBottom: 16,
          }}
        >
          {errorMessage}
        </Text>

        <Pressable
          onPress={refresh}
          style={{
            backgroundColor: COLORS.navy,
            paddingHorizontal: 18,
            paddingVertical: 12,
            borderRadius: 14,
          }}
        >
          <Text style={{ color: COLORS.white, fontWeight: '700' }}>{t('retry')}</Text>
        </Pressable>
      </SafeAreaView>
    )
  }

  const isSupervisor = userRole === 'supervisor'
  const isOwnerRole = isOwner(String(userRole))
  const moneyRole = canFinance(String(userRole))

  if (!isSupervisorPlus(userRole)) {
    return (
      <SafeAreaView
        style={{
          flex: 1,
          justifyContent: 'center',
          alignItems: 'center',
          padding: 24,
          backgroundColor: COLORS.background,
        }}
      >
        <View
          style={{
            width: 82,
            height: 82,
            borderRadius: 24,
            backgroundColor: '#FEF2F2',
            justifyContent: 'center',
            alignItems: 'center',
            marginBottom: 16,
          }}
        >
          <MaterialCommunityIcons
            name="shield-lock-outline"
            size={38}
            color={COLORS.red}
          />
        </View>

        <Text
          style={{
            fontSize: 26,
            fontWeight: '800',
            color: COLORS.navy,
            marginBottom: 10,
          }}
        >
          {t('managerOnly')}
        </Text>

        <Text
          style={{
            color: COLORS.text,
            textAlign: 'center',
            lineHeight: 22,
          }}
        >
          {t('noPermissionManagerDashboard')}
        </Text>
      </SafeAreaView>
    )
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: COLORS.background }}>
      <ScrollView contentContainerStyle={{ padding: 20 }}>
        {/* Needs you - first, above everything. Big number, plain words. */}
        <Pressable
          onPress={() => router.push('/manager/today' as any)}
          accessibilityRole="button"
          accessibilityLabel={`${t('needsYouTitle')}: ${needsCount}`}
          style={{
            backgroundColor: needsCount > 0 ? COLORS.navy : COLORS.card,
            borderRadius: 24,
            padding: 18,
            borderWidth: 1,
            borderColor: needsCount > 0 ? COLORS.navy : COLORS.border,
            marginBottom: 14,
            flexDirection: 'row',
            alignItems: 'center',
          }}
        >
          <View style={{ width: 66, height: 66, borderRadius: 20, backgroundColor: needsCount > 0 ? COLORS.teal : COLORS.greenSoft, justifyContent: 'center', alignItems: 'center', marginRight: 14 }}>
            {needs.loading && !needs.board ? (
              <ActivityIndicator color={COLORS.teal} />
            ) : needsCount > 0 ? (
              <Text style={{ color: COLORS.white, fontSize: 28, fontWeight: '900' }}>{needsCount > 99 ? '99+' : needsCount}</Text>
            ) : (
              <MaterialCommunityIcons name="check-circle" size={34} color={COLORS.green} />
            )}
          </View>
          <View style={{ flex: 1 }}>
            <Text style={{ color: needsCount > 0 ? COLORS.white : COLORS.navy, fontSize: 22, fontWeight: '900', marginBottom: 4 }}>{t('needsYouTitle')}</Text>
            <Text style={{ color: needsCount > 0 ? '#D9F6FB' : COLORS.subtext, fontSize: 15, lineHeight: 20 }}>
              {needs.loading && !needs.board
                ? t('needsYouLoading')
                : needs.error
                  ? t('todayCardSubtitle')
                  : needsCount > 0
                    ? (needsCount === 1 ? t('needsYouCountOne') : t('needsYouCount', { n: needsCount }))
                    : needs.partial ? t('needsYouPartial') : t('needsYouCardAllClear')}
            </Text>
          </View>
          <MaterialCommunityIcons name="chevron-right" size={28} color={needsCount > 0 ? COLORS.white : COLORS.subtext} />
        </Pressable>

        <View
          style={{
            backgroundColor: COLORS.navy,
            borderRadius: 28,
            padding: 22,
            marginBottom: 18,
          }}
        >
          <View
            style={{
              width: 78,
              height: 78,
              borderRadius: 22,
              backgroundColor: COLORS.white,
              justifyContent: 'center',
              alignItems: 'center',
              overflow: 'hidden',
              marginBottom: 14,
            }}
          >
            <Image
              source={
                logoUrl
                  ? { uri: logoUrl }
                  : require('../../assets/images/siteofficeiq-logo.png')
              }
              style={{
                width: 58,
                height: 58,
                resizeMode: 'contain',
              }}
            />
          </View>

          <Text
            style={{
              color: COLORS.white,
              fontSize: 28,
              fontWeight: '800',
              marginBottom: 6,
            }}
          >
            {isSupervisor ? t('supervisorDashboard') : t('managerDashboard')}
          </Text>

          <Text
            style={{
              color: '#D9F6FB',
              lineHeight: 22,
            }}
          >
            {isSupervisor ? t('supervisorDashboardIntro') : t('managerDashboardIntro')}
          </Text>
        </View>

        {/* The Today card became the Needs-you card at the top of this tab:
            same screen, but the count of what is waiting is what gets it opened. */}
        {moneyRole && (
          <ManagerCard
            title={t('moneyCard')}
            subtitle={t('moneyCardSubtitle')}
            icon="cash-multiple"
            iconBg={COLORS.greenSoft}
            iconColor={COLORS.green}
            onPress={() => router.push('/manager/money' as any)}
          />
        )}

        {/* The owner's five numbers. Owners only; managers never see it. */}
        {isOwnerRole && (
          <ManagerCard
            title={t('ownerView')}
            subtitle={t('ownerViewIntro')}
            icon="view-dashboard-outline"
            iconBg={COLORS.tealSoft}
            iconColor={COLORS.teal}
            onPress={() => router.push('/owner' as any)}
          />
        )}

        {/* Time & Payroll shows pay $ (wages, labor) → owner/manager only, never supervisor. */}
        {!isSupervisor && (
          <ManagerCard
            title={t('timeAndPayroll')}
            subtitle={t('timeAndPayrollSubtitle')}
            icon="clock-outline"
            iconBg={COLORS.navySoft}
            iconColor={COLORS.navy}
            onPress={() => router.push('/manager/time-clock')}
          />
        )}

        {/* Time off: approve or deny on the phone (2026-12-08). Managers only,
            the same people the web and the database let answer. */}
        {canTimeOff && (
          <ManagerCard
            title={t('timeOffTitle')}
            subtitle={timeOffWaiting > 0 ? t('timeOffPendingCount', { n: timeOffWaiting }) : t('timeOffCardSubtitle')}
            icon="beach"
            iconBg={COLORS.amberSoft}
            iconColor={COLORS.amber}
            badge={timeOffWaiting}
            onPress={() => router.push('/manager/time-off' as any)}
          />
        )}

        {/* Crew status is read-only (who's clocked in + location, no $); RLS scopes a
            supervisor to their assigned projects' crew. */}
        <ManagerCard
          title={t('crewStatus')}
          subtitle={t('crewStatusSubtitle')}
          icon="map-marker-radius-outline"
          iconBg={COLORS.tealSoft}
          iconColor={COLORS.teal}
          onPress={() => router.push('/manager/crew-status' as any)}
        />

        {/* Projects & Plans and Job Kits are gone from here. Both duplicated what
            the project itself already offers — Projects on the home screen, and
            Job Kit inside a project — and a second way in only splits the habit. */}

        {!isSupervisor && (
          <ManagerCard
            title={t('finance')}
            subtitle={t('financeSubtitle')}
            icon="cash-multiple"
            iconBg={COLORS.tealSoft}
            iconColor={COLORS.teal}
            onPress={() => router.push('/manager/finance')}
          />
        )}

        {!isSupervisor && (
          <ManagerCard
            title={t('reports')}
            subtitle={t('reportsSubtitle')}
            icon="clipboard-text-outline"
            iconBg={COLORS.navySoft}
            iconColor={COLORS.navy}
            onPress={() => router.push('/manager/reports')}
          />
        )}

        {/* Inspections moved onto the project itself, next to Tasks and Schedule —
            an inspection belongs to a job, not to a manager menu. Both roles see
            it there; only a manager can change the list. */}

        {!isSupervisor && (
          <ManagerCard
            title={t('safety')}
            subtitle={t('safetySubtitle')}
            icon="shield-check-outline"
            iconBg={COLORS.navySoft}
            iconColor={COLORS.navy}
            onPress={() => router.push('/manager/safety')}
          />
        )}

        {!isSupervisor && (
          <ManagerCard
            title={t('settings')}
            subtitle={t('settingsSubtitle')}
            icon="cog-outline"
            iconBg={COLORS.tealSoft}
            iconColor={COLORS.teal}
            onPress={() => router.push('/manager/settings')}
          />
        )}
      </ScrollView>
    </SafeAreaView>
  )
}