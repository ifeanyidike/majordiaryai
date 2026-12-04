import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { useEffect, useMemo, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, View } from 'react-native';
import {
  Button, EmptyState, Header, Screen, Text, SkeletonList, useOfflineBarSpace, useToast,
} from '@/components';
import { colors, radius, spacing, status } from '@/theme';
import { daysSince } from '@/lib/dates';
import { AppNotification, useAppStore } from '@/store/useAppStore';
import { useAuthStore } from '@/store/useAuthStore';
import {
  NotificationType, notificationTypeEnabled, useSettingsStore,
} from '@/store/useSettingsStore';
import { errorMessage } from '@/lib/api';
import { SAVED_FOR_LATER } from '@/lib/outbox';

/** Notification type → icon + accent, drawn from the semantic status palette. */
// One entry per type the backend actually emits (NOTIFICATION_TYPES). This
// table used to list `calving`, `heat`, `pregnancy`, `breeding` and
// `vaccination` — none of which anything has ever sent — while missing
// `breeding_due`, which IS sent, and so drew a generic bell.
const TYPE_META: Record<NotificationType, { icon: keyof typeof Ionicons.glyphMap; color: string }> = {
  dry_off:      { icon: 'moon', color: status.dry.fg },
  dry_pen:      { icon: 'moon', color: status.dry.fg },
  breeding_due: { icon: 'flame', color: status.heat.fg },
  open:         { icon: 'ellipse-outline', color: status.open.fg },
  calving:      { icon: 'heart', color: status.fresh.fg },
  preg_check:   { icon: 'medkit', color: status.inseminated.fg },
  self_inject:  { icon: 'create', color: status.needling.fg },
  birth_check:  { icon: 'help-circle', color: status.calving.fg },
  route_change: { icon: 'swap-horizontal', color: status.inseminated.fg },
};

function metaFor(type: string) {
  return TYPE_META[type as NotificationType]
    ?? { icon: 'notifications' as const, color: colors.primary };
}

function relativeTime(iso: string): string {
  if (!iso) return '';
  const d = daysSince(iso);
  if (d === 0) return 'Today';
  if (d === 1) return 'Yesterday';
  if (d < 7) return `${d} days ago`;
  return new Date(iso).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' });
}

export default function NotificationsScreen() {
  // The last row stays clear of the offline bar.
  const barSpace = useOfflineBarSpace();
  const router = useRouter();
  const {
    notifications: allNotifications, notificationsLoading, farms, cows,
    fetchNotifications, markNotificationRead, markAllNotificationsRead, answerNotification,
    acknowledgeNotification,
  } = useAppStore();
  const role = useAuthStore((s) => s.user?.role);
  const toast = useToast();
  const [answering, setAnswering] = useState<string | null>(null);
  const [acknowledging, setAcknowledging] = useState<string | null>(null);

  // Josh's change requests (Dec 1): Acknowledge takes it off this person's
  // list, so the list is what is left to do rather than a log.
  const acknowledge = async (n: AppNotification) => {
    setAcknowledging(n.id);
    try {
      const { queued } = await acknowledgeNotification(n.id);
      if (queued) toast.show(SAVED_FOR_LATER, 'cloud-offline', 'info');
    } catch (e: any) {
      toast.error(errorMessage(e, 'Could not acknowledge it'));
    } finally {
      setAcknowledging(null);
    }
  };

  // Josh's change requests (Nov 20): the farm answers "Moved to dry pen?" on
  // Day 223 and the technician "Has she given birth?" on Day 293. Yes to the
  // birth check opens her calving form, to add the calf.
  const answer = async (n: AppNotification, value: 'yes' | 'no') => {
    setAnswering(n.id);
    try {
      const { queued } = await answerNotification(n.id, value);
      if (n.type === 'birth_check' && value === 'yes' && n.cowId) {
        router.push({ pathname: '/cow/[id]', params: { id: n.cowId, action: 'calving' } });
      } else if (queued) {
        toast.show(SAVED_FOR_LATER, 'cloud-offline', 'info');
      } else {
        toast.success('Answer saved');
      }
    } catch (e: any) {
      toast.error(errorMessage(e, 'Could not save the answer'));
      fetchNotifications();
    } finally {
      setAnswering(null);
    }
  };
  const prefs = useSettingsStore((s) => s.notifications);

  useEffect(() => { fetchNotifications(); }, []);

  // Settings' notification toggles used to write to a store nothing read, so
  // switching a topic off changed nothing. This is the list they control.
  const notifications = useMemo(
    () => allNotifications.filter((n) => notificationTypeEnabled(n.type, prefs)),
    [allNotifications, prefs],
  );
  const hiddenCount = allNotifications.length - notifications.length;

  const farmName = (id?: string) => (id ? farms.find((f) => f.id === id)?.name : undefined);
  // The message already names her, but the footer is what a technician scans
  // down the list for — and it is the name the farm uses, not just the tag.
  const cowLabel = (id?: string) =>
    id ? cows.find((c) => c.id === id)?.label : undefined;

  const onPress = (n: AppNotification) => {
    if (!n.read) markNotificationRead(n.id);
    if (n.cowId) router.push({ pathname: '/cow/[id]', params: { id: n.cowId } });
    // A farm taken off your route is no longer yours to open.
    else if (n.farmId && farmName(n.farmId)) {
      router.push({ pathname: '/farm/[id]', params: { id: n.farmId } });
    }
  };

  const unread = notifications.filter((n) => !n.read).length;

  return (
    <Screen scroll={false} padded={false}>
      <FlatList
        data={notifications}
        keyExtractor={(n) => n.id}
        contentContainerStyle={{ paddingHorizontal: spacing.xl, paddingBottom: Math.max(spacing.huge, barSpace) }}
        refreshControl={
          <RefreshControl
            refreshing={notificationsLoading}
            onRefresh={fetchNotifications}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
        ListHeaderComponent={
          <>
            <Header
              back
              title="Notifications"
              subtitle={unread > 0 ? `${unread} unread` : 'All caught up'}
              right={unread > 0 ? (
                <Pressable
                  onPress={markAllNotificationsRead}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={`Mark all ${unread} as read`}
                >
                  <Text variant="label" color={colors.primary}>Mark all read</Text>
                </Pressable>
              ) : undefined}
            />
            {notificationsLoading && notifications.length === 0 ? (
              <View style={{ marginTop: spacing.lg }}><SkeletonList count={5} /></View>
            ) : null}
            {hiddenCount > 0 ? (
              <Pressable onPress={() => router.push('/settings')} style={styles.hiddenNote}>
                <Ionicons name="filter" size={14} color={colors.textSecondary} />
                <Text variant="caption" color={colors.textSecondary}>
                  {hiddenCount} hidden by your notification settings
                </Text>
              </Pressable>
            ) : null}
          </>
        }
        ListEmptyComponent={
          notificationsLoading ? null : hiddenCount > 0 ? (
            <EmptyState
              icon="filter"
              title="All filtered out"
              message={`You have ${hiddenCount} ${hiddenCount === 1 ? 'notification' : 'notifications'}, but the topics they belong to are switched off.`}
              action={{ label: 'Notification settings', icon: 'options-outline',
                        onPress: () => router.push('/settings') }}
            />
          ) : (
            <EmptyState
              icon="notifications-off-outline"
              title="No notifications"
              message={role === 'technician'
                ? 'Birth checks and route changes show up here.'
                : 'Dry-offs, cows ready to breed and cows needing a decision show up here.'}
            />
          )
        }
        renderItem={({ item: n }) => {
          const meta = metaFor(n.type);
          return (
            <Pressable
              onPress={() => onPress(n)}
              style={[styles.row, !n.read && styles.rowUnread]}
              accessibilityRole="button"
              accessibilityLabel={n.message}
            >
              <View style={[styles.iconWrap, { backgroundColor: `${meta.color}1A` }]}>
                <Ionicons name={meta.icon} size={20} color={meta.color} />
              </View>
              <View style={styles.body}>
                {/* Farm first, then the message, then the cow. Which farm is
                    the context you need before the detail makes sense — a
                    technician reading a feed that spans a dozen of them
                    cannot act on "she is due" until they know whose barn. */}
                <View style={styles.topLine}>
                  <Text variant="label" color={meta.color} numberOfLines={1} style={styles.flex1}>
                    {farmName(n.farmId)
                      ?? (n.type === 'route_change' ? 'Route change' : 'Unassigned farm')}
                  </Text>
                  <Text variant="caption" color={colors.textMuted}>
                    {relativeTime(n.createdAt)}
                  </Text>
                </View>
                <Text variant="body" numberOfLines={3}>
                  {n.message}
                </Text>
                {cowLabel(n.cowId) ? (
                  <View style={styles.cowLine}>
                    <Ionicons name="pricetag-outline" size={13} color={colors.textMuted} />
                    <Text variant="caption" color={colors.textMuted} numberOfLines={1}>
                      {cowLabel(n.cowId)}
                    </Text>
                  </View>
                ) : null}
                {n.canAnswer ? (
                  <View style={styles.answers}>
                    <Button compact variant="secondary" label="No" style={styles.flex1}
                            disabled={answering === n.id} onPress={() => answer(n, 'no')} />
                    <Button compact label="Yes" icon="checkmark" style={styles.flex1}
                            loading={answering === n.id} onPress={() => answer(n, 'yes')} />
                  </View>
                ) : n.answer ? (
                  <Text variant="caption" color={colors.textSecondary}>
                    Answered {n.answer === 'yes' ? 'Yes' : 'No'}
                  </Text>
                ) : null}
                {/* On every notice, a question too (Josh, Dec 1: "all should
                    have acknowledge button"): it leaves this person's list,
                    answered or not. */}
                <Button compact variant="secondary" label="Acknowledge" icon="checkmark"
                        style={styles.acknowledge} loading={acknowledging === n.id}
                        disabled={answering === n.id} onPress={() => acknowledge(n)} />
              </View>
              {!n.read ? <View style={styles.dot} /> : null}
            </Pressable>
          );
        }}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex1: { flex: 1 },
  topLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: spacing.hairline,
  },
  answers: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
  acknowledge: { alignSelf: 'flex-start', marginTop: spacing.sm },
  cowLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginTop: spacing.xs,
  },
  hiddenNote: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginBottom: spacing.md,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.md,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.lg,
    marginBottom: spacing.sm + 2,
  },
  rowUnread: {
    borderColor: colors.primary,
    backgroundColor: colors.primarySoft,
  },
  iconWrap: {
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: { flex: 1, gap: spacing.hairline },
  dot: {
    width: 9,
    height: 9,
    borderRadius: 5,
    backgroundColor: colors.primary,
    marginTop: 6,
  },
});
