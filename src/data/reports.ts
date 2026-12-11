import { WorklistReport } from './types';

/**
 * Presentation helpers for reports.
 *
 * This file used to hold a second implementation of every report rule — which
 * cows are on the Heat Report, when a cow is overdue, and so on — alongside the
 * backend's. Two copies of a membership rule drift, and a drifted rule makes a
 * cow silently disappear from a technician's day. The rules now live in
 * `backend/app/services/report_catalog.py` and only there; the client renders
 * the server's rows and owns nothing but their appearance.
 */

/**
 * Heat-check window, days after insemination. Mirrors status_engine.HEAT_WINDOW
 * on the server, which decides the Heat Report; the app only uses it to offer
 * the check and to label the cow. Josh, Oct 4: "every time a cow is
 * inseminated she must appear on the Heat Report 19 days later".
 */
export const HEAT_WINDOW = [19, 25] as const;

/**
 * Mirrors status_engine.MIN_DAYS_POST_CALVING_TO_BREED: the post-calving
 * window a farm starts with. Each farm can change its own (Josh, Dec 11). The
 * server decides who may be bred; the app uses the farm's window to ask
 * "Are you sure?" first.
 */
export const MIN_DAYS_POST_CALVING_TO_BREED = 60;

/** Reports that read as a daily route, shown first on the Reports hub. */
export const DAILY_REPORT_TYPES = [
  'heat', 'breed-today', 'timed-breeding', 'needling', 'prostaglandin', 'insemination',
];

/** Program reports — event- or day-triggered rather than daily. */
export const PROGRAM_REPORT_TYPES = [
  'pregnancy-check', 'vaccination', 'post-calving', 'dry-report', 'fresh', 'open-report',
];

/** What a vet's worklist carries — mirrors the server's VET_REPORT_TYPES. */
export const VET_REPORT_TYPES = ['pregnancy-check', 'pregnant', 'calving-due'];

/** Reference lists: never work, never counted in a workload. */
export const LIST_REPORT_TYPES = [
  'calving-due', 'pregnant', 'open', 'cull', 'do-not-breed',
];

/**
 * Titles and icons for reports with no rows today. When the server returns a
 * report it wins — these only fill the gap so an empty report still has a name.
 */
const REPORT_TITLES: Record<string, string> = {
  heat: 'Heat Report',
  'breed-today': "Today's Breed Report",
  'timed-breeding': 'Timed Breeding Report',
  needling: 'Needling Report',
  prostaglandin: 'Prostaglandin Report',
  'farmer-injection': 'Farmer Injection',
  insemination: 'Insemination Program',
  'pregnancy-check': 'Pregnancy Report',
  vaccination: 'Scheduled Vaccinations',
  'dry-report': 'Dry Report',
  'post-calving': 'Vaccine Report',
  'calving-due': 'Upcoming Calvings',
  fresh: 'Fresh / Calving Report',
  'open-report': 'Open Cow Report',
  pregnant: 'Pregnant Cow List',
  open: 'Open Cow List',
  cull: 'Cull Cow List',
  'do-not-breed': 'Do Not Breed List',
};

const REPORT_ICONS: Record<string, string> = {
  heat: 'flame',
  'breed-today': 'flash',
  'timed-breeding': 'flask',
  needling: 'fitness',
  prostaglandin: 'eye',
  'farmer-injection': 'create',
  insemination: 'git-branch',
  'pregnancy-check': 'medkit',
  vaccination: 'shield-checkmark',
  'dry-report': 'moon',
  'post-calving': 'bandage',
  'calving-due': 'alarm',
  fresh: 'heart',
  'open-report': 'ellipse-outline',
  pregnant: 'heart-circle',
  open: 'list-circle',
  cull: 'alert-circle',
  'do-not-breed': 'ban',
};

export const knownReportType = (type: string) => type in REPORT_TITLES;

/** Reports of the given types that currently have rows, in the order listed. */
export function reportsIn(reports: WorklistReport[], types: string[]): WorklistReport[] {
  return types
    .map((type) => reports.find((r) => r.type === type))
    .filter((r): r is WorklistReport => r !== undefined);
}

/** A report the server didn't return has no cows — render the zero state. */
export function emptyReport(type: string): WorklistReport {
  return {
    type,
    title: REPORT_TITLES[type] ?? 'Report',
    icon: REPORT_ICONS[type] ?? 'document-text',
    statusKey: 'open',
    isWorkReport: !LIST_REPORT_TYPES.includes(type),
    count: 0,
    subtitle: '0 cows',
    canRecord: false,
    cows: [],
  };
}
