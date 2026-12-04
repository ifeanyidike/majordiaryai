import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useEffect, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, View } from 'react-native';
import Animated from 'react-native-reanimated';
import {
  CowRecordSheet,
  EmptyState,
  ErrorBanner,
  Header,
  Screen,
  StatusPill,
  Text,
  SkeletonList,
  useOfflineBarSpace,
} from '@/components';
import { colors, radius, shadows, spacing, useMotion } from '@/theme';
import { emptyReport, knownReportType } from '@/data/reports';
import { WorklistCow } from '@/data/types';
import { farmWorklist, herdIdLabel, reportFromWorklist, useAppStore, worklistFarms } from '@/store/useAppStore';
import { pendingFor, useOutbox } from '@/lib/outbox';

/**
 * Layer 3 — the report itself: every cow on it, the exact action for each, and
 * where to record the outcome.
 *
 * Rows, actions and "can this user record it" all come from the server. The
 * screen decides nothing about membership — including which form opens, since
 * offering one the API would answer with a 403 is worse than offering none.
 */
/**
 * What the pill says on a report row, where that differs from the cow's status.
 *
 * On these two screens the pill names the JOB, not the animal: a cow on the
 * Heat Report needs checking for heat, one on the Pregnancy Report needs a
 * pregnancy check. Everywhere else — her profile, the herd list — she is
 * still "Inseminated", because that is what she IS. ("Check Heat" is the
 * global label too: heat is only ever a predicted window, never a fact.)
 */
const ROW_PILL_LABEL: Record<string, string> = {
  heat: 'Check Heat',
  prostaglandin: 'Check Heat',
  'breed-today': 'Breed Today',
  'pregnancy-check': 'Check Pregnancy',
  needling: 'Give Injection',
};

/** Reports whose rows are about a heat, whatever her status. */
const HEAT_REPORTS = ['heat', 'prostaglandin', 'breed-today'];

export default function ReportDetailScreen() {
  // The last row stays clear of the offline bar.
  const barSpace = useOfflineBarSpace();
  const motion = useMotion();
  const { type, farmId } = useLocalSearchParams<{ type: string; farmId?: string }>();
  const router = useRouter();
  const state = useAppStore();
  const outbox = useOutbox((s) => s.items);
  const { worklist, worklistLoading, worklistError, fetchWorklist, ensureWorklist } = state;
  const [active, setActive] = useState<WorklistCow | null>(null);

  useEffect(() => {
    ensureWorklist();
  }, [type, farmId]);

  if (!type || !knownReportType(type)) {
    return (
      <Screen>
        <Header back title="Report" />
        <EmptyState
          icon="help-circle-outline"
          title="Report not found"
          message="This report type doesn't exist. Head back and pick one from the Reports tab."
        />
      </Screen>
    );
  }

  const farm = farmWorklist(state, farmId);
  const report = reportFromWorklist(state, type, farmId) ?? emptyReport(type);
  const list = report.cows;
  const loading = worklistLoading && !worklist;

  // Always the full worklist — a farm-scoped fetch would replace the whole
  // store slice with a one-farm payload and corrupt every other screen.
  const refresh = () => fetchWorklist();

  // A farm handed to someone else today is reference, not work — recording on
  // it would double-enter against whoever is actually covering the visit.
  //
  // Rows carry their own farmId, so the gate is evaluated PER ROW rather than
  // from the screen's optional farmId param: opened from the Reports hub or a
  // dashboard there is no farmId, and the gate silently never fired.
  const handedOff = new Set(
    worklistFarms(state)
      .filter((f) => f.schedule === 'reassigned' || f.schedule === 'skipped')
      .map((f) => f.farmId),
  );
  const isHandedOff = (cowFarmId: string) => handedOff.has(cowFarmId);
  const reassignedAway = farm != null && handedOff.has(farm.farmId);
  const canRecord = report.canRecord && !reassignedAway;

  return (
    <Screen scroll={false} padded={false}>
      <FlatList
        data={list}
        keyExtractor={(cow) => cow.cowId}
        contentContainerStyle={{ paddingHorizontal: spacing.xl, paddingBottom: Math.max(spacing.huge, barSpace) }}
        refreshControl={
          <RefreshControl
            refreshing={worklistLoading && !!worklist}
            onRefresh={refresh}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
        ListHeaderComponent={
          <>
            <Header
              back
              title={report.title}
              subtitle={
                [farm?.farmName, `${list.length} ${list.length === 1 ? 'cow' : 'cows'}`]
                  .filter(Boolean)
                  .join(' · ')
              }
            />
            {worklistError ? <ErrorBanner message={worklistError} onRetry={refresh} /> : null}
            {loading ? (
              <View style={{ marginTop: spacing.lg }}><SkeletonList count={4} variant="card" /></View>
            ) : null}
            {!canRecord && list.length > 0 ? (
              <View style={styles.readOnly}>
                <Ionicons name="eye-outline" size={15} color={colors.textSecondary} />
                <Text variant="caption" color={colors.textSecondary} style={styles.flex1}>
                  {reassignedAway
                    ? `${farm?.scheduleLabel ?? 'Reassigned today'} — view only.`
                    : type === 'pregnancy-check'
                      ? 'View only — the veterinarian records the result for this report.'
                      : "View only — your role can't record results on this report."}
                </Text>
              </View>
            ) : null}
          </>
        }
        ListEmptyComponent={
          loading || worklistError ? null : (
            <EmptyState title="No cows in this report" message="Nothing due here right now." />
          )
        }
        renderItem={({ item: cow, index }) => (
          <Animated.View entering={motion.down(index)}>
            <Pressable
              style={[styles.row, pendingFor(outbox, cow.cowId).length > 0 && styles.rowPending]}
              onPress={() =>
                // Already recorded on this phone (offline mode): the quick form
                // would record her twice. Her page shows what is waiting.
                !isHandedOff(cow.farmId) && cow.recordKind && !pendingFor(outbox, cow.cowId).length
                  ? setActive(cow)
                  : router.push({ pathname: '/cow/[id]', params: { id: cow.cowId } })
              }
              accessibilityRole="button"
              accessibilityLabel={`${cow.label}. ${cow.action}`}
            >
              <View style={styles.rowTop}>
                <View style={styles.flex1}>
                  <Text variant="subheading" numberOfLines={2}>
                    {cow.label}
                  </Text>
                  {/* Tags can repeat on a farm; this says which animal it is. */}
                  {herdIdLabel(cow) ? (
                    <Text variant="caption" color={colors.textSecondary}>{herdIdLabel(cow)}</Text>
                  ) : null}
                  {/* Offline mode: recorded on this phone, not sent yet. */}
                  {pendingFor(outbox, cow.cowId).length ? (
                    <View style={styles.pendingRow}>
                      <Ionicons name="cloud-offline" size={13} color={colors.textSecondary} />
                      <Text variant="caption" color={colors.textSecondary}>Saved on this phone — waiting to sync</Text>
                    </View>
                  ) : null}
                </View>
                <StatusPill
                  kind={HEAT_REPORTS.includes(report.type) ? 'heat' : cow.status}
                  label={ROW_PILL_LABEL[report.type]}
                />
              </View>

              {/* Action Required — the imperative instruction for today. The
                  reference lists (Pregnant, Cull, Do Not Breed...) have none,
                  and printed a bare arrow on every row. */}
              {cow.action ? (
                <View style={styles.actionRow}>
                  <Ionicons name="arrow-forward-circle" size={15} color={colors.primary} />
                  <Text variant="body" color={colors.text} style={styles.flex1}>
                    {cow.action}
                  </Text>
                </View>
              ) : null}

              <View style={styles.metaRow}>
                {/* Down here rather than beside the tag, where it squeezed the
                    tag to "CA 12…" on every overdue cow. */}
                {cow.overdue ? (
                  <View style={styles.overdue}>
                    <Text variant="caption" color={colors.danger}>Overdue</Text>
                  </View>
                ) : null}
                <Text variant="caption" color={colors.textMuted} numberOfLines={1} style={styles.flex1}>
                  {cow.detail}
                </Text>
                <Text variant="caption" color={colors.primary}>
                  {!isHandedOff(cow.farmId) && cow.recordKind && !pendingFor(outbox, cow.cowId).length
                    ? 'Tap to record' : 'Open profile'}
                </Text>
              </View>
            </Pressable>
          </Animated.View>
        )}
      />

      <CowRecordSheet
        visible={!!active}
        cow={active ?? undefined}
        reportType={type}
        onClose={() => setActive(null)}
        onRecorded={refresh}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  pendingRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 2 },
  rowPending: { opacity: 0.6 },
  flex1: { flex: 1 },
  row: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.lg,
    marginBottom: spacing.sm + 2,
    gap: spacing.sm,
    ...shadows.card,
  },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  actionRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  overdue: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 1,
    borderRadius: radius.pill,
    backgroundColor: colors.primarySoft,
  },
  readOnly: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
});
