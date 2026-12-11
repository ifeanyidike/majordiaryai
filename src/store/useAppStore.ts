import { create } from 'zustand';
import { api, ApiError, isApiConfigured, isDemoMode, errorMessage } from '@/lib/api';
import { canTry } from '@/lib/net';
import { randomUUID } from 'expo-crypto';
import { daysBetween, daysSince, parseLocalDate, todayISO } from '@/lib/dates';
import type { OfflineCopy } from '@/lib/offlineCopy';
import { saveOutcome, useOutbox } from '@/lib/outbox';
import { HEAT_WINDOW, MIN_DAYS_POST_CALVING_TO_BREED } from '@/data/reports';
import { notificationTypeEnabled, useSettingsStore } from '@/store/useSettingsStore';
import {
  ActiveProtocol, Bull, Cow, CowStatus, Farm, HealthStatus, HistoryEvent, StaffUser,
  TechnicianInput, Vet,
  VisitAssignment, Worklist, WorklistCow, WorklistFarm, WorklistReport,
} from '@/data/types';
import {
  cows as demoCows,
  farms as demoFarms,
  demoMessages,
  demoWorklist,
  vets as demoVets,
} from '@/data/mock';

export type { Role } from './useAuthStore';

// ── API response shapes (snake_case) ─────────────────────────

interface ApiFarm {
  id: string; name: string; owner_name: string; address: string;
  city: string; province: string; postal_code?: string | null;
  phone: string; email: string;
  herd_size: number; cow_count?: number;
  assigned_technician_id?: string; assigned_technician_name?: string | null;
  assigned_technician_phone?: string | null;
  assigned_technician_email?: string | null;
  visit_weekdays?: number[]; visit_schedule_label?: string | null;
  self_inject_needling?: boolean; self_vaccinate?: boolean;
  auto_dry_off?: boolean; auto_calving?: boolean;
  breed_after_calving_days?: number;
  notes?: string | null;
}

interface ApiCow {
  id: string; ear_tag?: string | null; name?: string | null; label?: string;
  herd_id?: string | null;
  farm_id: string; farm_name?: string; calving_assumed?: boolean;
  sire?: string | null; maternal_sire?: string | null;
  do_not_breed?: boolean;
  status: string; breed?: string; date_of_birth?: string;
  lactation_number: number; current_program?: string;
  notes?: string | null;
  health_status?: string | null; recheck_due_date?: string | null;
  last_calving_date?: string; last_insemination_date?: string;
  last_insemination_id?: string; bull_used?: string;
  due_date?: string; dry_date?: string;
  is_milking?: boolean;
}

interface ApiNotification {
  id: string; farm_id?: string | null; user_id?: string | null; cow_id?: string | null;
  type: string; message: string; read: boolean; created_at: string;
  answer?: 'yes' | 'no' | null; asks?: boolean; can_answer?: boolean;
}

interface ApiVet {
  id: string; name: string; clinic?: string | null;
  phone?: string | null; email?: string | null; farm_ids: string[];
  upcoming_visits?: number; pending_cases?: number;
}

interface ApiWorklistCow {
  cow_id: string; ear_tag?: string | null; herd_id?: string | null;
  name?: string | null; label?: string;
  farm_id: string; status: string;
  action: string; detail: string;
  lactation_number?: number;
  days_in_milk?: number | null; days_post_ai?: number | null;
  last_insemination_id?: string | null; last_insemination_date?: string | null;
  last_calving_date?: string | null; health_status?: string | null;
  record_kind?: string | null;
  treatment?: string | null; protocol?: string | null; protocol_day?: number | null;
  needling_record_id?: string | null;
  needling_completed?: boolean;
  overdue?: boolean;
  missed_shots?: number;
  also_pending?: number;
}

interface ApiWorklistReport {
  type: string; title: string; icon: string; status_key: string;
  is_work_report: boolean; count: number; subtitle: string; can_record: boolean;
  cows?: ApiWorklistCow[];
}

interface ApiWorklistFarm {
  farm_id: string; farm_name: string;
  address?: string | null; city?: string | null;
  province?: string | null; phone?: string | null;
  schedule: string; schedule_label: string;
  covering_technician?: string | null; reassign_reason?: string | null;
  visit_weekdays?: number[]; visit_schedule_label?: string | null;
  next_visit_date?: string | null;
  total_cows?: number;
  reports?: ApiWorklistReport[];
}

interface ApiWorklist {
  date: string;
  farms?: ApiWorklistFarm[];
}

interface ApiHerdSummary {
  farm_id?: string;
  total?: number;
  // Per-farm status counts. Kept so a multi-farm scope can aggregate the
  // pregnancy rate from counts (the only honest way) rather than averaging rates.
  fresh?: number; open?: number; needling?: number;
  inseminated?: number; pregnant?: number; dry?: number;
  pregnancy_rate?: number;
  conception_rate?: number;
  services_per_conception?: number | null;
  upcoming_calvings_30d?: number;
}

/** What the cow form collects. Creating needs a farm; editing never moves one. */
export interface CowInput {
  /** Either identifier, or both — the API refuses neither. */
  earTag?: string;
  name?: string;
  farmId: string;
  breed?: string;
  dateOfBirth?: string;
  sex?: 'female' | 'male';
  lactationNumber: number;
  notes?: string;
  sire?: string;
  maternalSire?: string;
  doNotBreed?: boolean;
  /** Her ID in the herd software. Needed when her tag is already on the farm. */
  herdId?: string;
  /** The answer to "Are you sure?" when her tag is already on the farm. */
  allowSharedTag?: boolean;
}

/** What the vet form collects. */
export interface VetInput {
  name: string;
  clinic?: string;
  phone?: string;
  email?: string;
  farmIds: string[];
}

/** What the farm form collects — camelCase in, snake_case out in saveFarm. */
export interface FarmInput {
  name: string;
  ownerName: string;
  address?: string;
  city?: string;
  province?: string;
  postalCode?: string;
  phone?: string;
  email?: string;
  herdSize: number;
  assignedTechnicianId?: string;
  visitWeekdays: number[];
  /** This farm gives the last protocol hormone itself, the day before AI. */
  selfInjectNeedling?: boolean;
  /** …and the post-calving 2cc vaccine. */
  selfVaccinate?: boolean;
  /** Asked when the farm is created (Josh, Dec 1). */
  autoDryOff: boolean;
  autoCalving: boolean;
  breedAfterCalvingDays: number;
  notes?: string;
}

// ── Mappers ──────────────────────────────────────────────────

function mapFarm(f: ApiFarm): Farm {
  return {
    id: f.id, name: f.name, owner: f.owner_name,
    address: f.address ?? '', city: f.city ?? '',
    province: f.province ?? '',
    postalCode: f.postal_code ?? undefined,
    phone: f.phone ?? '',
    email: f.email ?? '',
    herdSize: f.cow_count ?? 0,
    reportedHerdSize: f.herd_size || undefined,
    // Display the technician's name, not the raw user id.
    assignedTechnician: f.assigned_technician_name ?? '',
    assignedTechnicianId: f.assigned_technician_id ?? undefined,
    assignedTechnicianPhone: f.assigned_technician_phone ?? undefined,
    assignedTechnicianEmail: f.assigned_technician_email ?? undefined,
    visitWeekdays: f.visit_weekdays ?? [0, 1, 2, 3, 4, 5],
    visitScheduleLabel: f.visit_schedule_label ?? undefined,
    selfInjectNeedling: f.self_inject_needling ?? false,
    selfVaccinate: f.self_vaccinate ?? false,
    autoDryOff: f.auto_dry_off ?? true,
    autoCalving: f.auto_calving ?? false,
    breedAfterCalvingDays: f.breed_after_calving_days ?? MIN_DAYS_POST_CALVING_TO_BREED,
    // The farm record carries no vet id and no activity feed. Both are
    // derived: the vet from its own farm coverage list (vetForFarm) and the
    // activities from the herd's real dates (farmUpcomingActivities). These
    // used to be hardcoded '' and [], so the farm page's "Upcoming Activities"
    // card read "Nothing scheduled" forever and the vet never resolved.
    vetId: '', upcomingActivities: [],
    notes: f.notes ? [f.notes] : [],
  };
}

const KNOWN_STATUSES: CowStatus[] = [
  'calf', 'heifer', 'fresh', 'open', 'needling', 'inseminated',
  'pregnant', 'dry', 'dnb', 'calving', 'cull', 'sold', 'dead',
];

function mapCow(c: ApiCow): Cow {
  const status: CowStatus = KNOWN_STATUSES.includes(c.status as CowStatus)
    ? (c.status as CowStatus)
    : 'open';

  // Days in milk runs from the last calving for as long as the server says
  // she is in milk: pregnant cows milk until dry-off (day 223), and a Cull cow
  // until she goes (Josh's test results, Nov 5).
  const daysInMilk = c.is_milking && c.last_calving_date ? daysSince(c.last_calving_date) : 0;

  // Days open is historical: calving → conception for pregnant/dry cows,
  // calving → today while the cow is still open.
  const daysOpen = !c.last_calving_date
    ? 0
    : ['pregnant', 'dry'].includes(status)
      ? daysBetween(c.last_calving_date, c.last_insemination_date)
      : daysSince(c.last_calving_date);

  // Inside the day 19–25 heat-check window after insemination (Josh, Oct 4:
  // "the Heat Report 19 days later").
  const dsi = daysSince(c.last_insemination_date);
  const inHeat = status === 'inseminated' && dsi >= HEAT_WINDOW[0] && dsi <= HEAT_WINDOW[1];

  return {
    id: c.id, earTag: c.ear_tag ?? undefined, herdId: c.herd_id ?? undefined, farmId: c.farm_id,
    calvingAssumed: c.calving_assumed ?? false,
    name: c.name ?? undefined,
    // The API computes the label so every screen names her identically; fall
    // back to whichever identifier a payload from an older server carries.
    label: c.label ?? c.name ?? c.ear_tag ?? '',
    status,
    inHeat,
    breed: c.breed ?? '', dateOfBirth: c.date_of_birth ?? '',
    lactationNumber: c.lactation_number ?? 0,
    currentProgram: c.current_program ?? '',
    currentLocation: c.farm_name ?? '',
    notes: c.notes ?? undefined,
    healthStatus: c.health_status === 'sick' ? 'sick' : c.health_status === 'healthy' ? 'healthy' : undefined,
    recheckDueDate: c.recheck_due_date ?? undefined,
    lastCalvingDate: c.last_calving_date,
    lastInseminationDate: c.last_insemination_date,
    lastInseminationId: c.last_insemination_id,
    bullUsed: c.bull_used,
    dueDate: c.due_date, dryDate: c.dry_date,
    daysInMilk, daysOpen,
    isMilking: c.is_milking ?? false,
    sire: c.sire ?? undefined,
    maternalSire: c.maternal_sire ?? undefined,
    doNotBreed: c.do_not_breed ?? false,
    history: {
      inseminations: [], pregnancyChecks: [], infections: [], vaccinations: [], treatments: [], calvings: [],
    },
  };
}

/**
 * The worklist arrives fully computed — this only renames snake_case to camel.
 * Deliberately no filtering, counting or rule evaluation: the moment the client
 * re-derives membership it becomes a second source of truth that can drift.
 */
function mapWorklist(w: ApiWorklist): Worklist {
  return {
    date: w.date,
    farms: (w.farms ?? []).map((f): WorklistFarm => ({
      farmId: f.farm_id,
      farmName: f.farm_name,
      address: f.address ?? undefined,
      city: f.city ?? undefined,
      province: f.province ?? undefined,
      phone: f.phone ?? undefined,
      schedule: (f.schedule as WorklistFarm['schedule']) ?? 'visit_today',
      scheduleLabel: f.schedule_label,
      coveringTechnician: f.covering_technician ?? undefined,
      reassignReason: f.reassign_reason ?? undefined,
      visitWeekdays: f.visit_weekdays ?? [],
      visitScheduleLabel: f.visit_schedule_label ?? undefined,
      nextVisitDate: f.next_visit_date ?? undefined,
      totalCows: f.total_cows ?? 0,
      reports: (f.reports ?? []).map((r): WorklistReport => ({
        type: r.type,
        title: r.title,
        icon: r.icon,
        statusKey: r.status_key,
        isWorkReport: r.is_work_report,
        count: r.count,
        subtitle: r.subtitle,
        canRecord: r.can_record,
        cows: (r.cows ?? []).map((c) => ({
          cowId: c.cow_id,
          earTag: c.ear_tag ?? undefined,
          herdId: c.herd_id ?? undefined,
          name: c.name ?? undefined,
          label: c.label ?? c.name ?? c.ear_tag ?? '',
          farmId: c.farm_id,
          status: c.status as CowStatus,
          action: c.action,
          detail: c.detail,
          lactationNumber: c.lactation_number ?? 0,
          daysInMilk: c.days_in_milk ?? null,
          daysPostAi: c.days_post_ai ?? null,
          lastInseminationId: c.last_insemination_id ?? undefined,
          lastInseminationDate: c.last_insemination_date ?? undefined,
          lastCalvingDate: c.last_calving_date ?? undefined,
          healthStatus: (c.health_status as HealthStatus | undefined) ?? undefined,
          recordKind: (c.record_kind as WorklistCow['recordKind']) ?? null,
          treatment: c.treatment ?? undefined,
          protocol: c.protocol ?? undefined,
          protocolDay: c.protocol_day ?? undefined,
          needlingRecordId: c.needling_record_id ?? undefined,
          needlingCompleted: c.needling_completed ?? false,
          overdue: c.overdue ?? false,
          missedShots: c.missed_shots ?? 0,
          alsoPending: c.also_pending ?? 0,
        })),
      })),
    })),
  };
}


function mapVet(v: ApiVet): Vet {
  return {
    id: v.id, name: v.name,
    clinic: v.clinic ?? '', phone: v.phone ?? '',
    email: v.email ?? '', farmIds: v.farm_ids.map(String),
    notes: '',
    upcomingVisits: v.upcoming_visits ?? 0,
    pendingCases: v.pending_cases ?? 0,
  };
}

function mapActiveProtocol(p: any): ActiveProtocol | undefined {
  if (!p) return undefined;
  return {
    protocol: p.protocol,
    steps: [...(p.records ?? [])]
      .sort((a: any, b: any) => a.protocol_day - b.protocol_day)
      .map((r: any) => ({
        id: r.id,
        day: r.protocol_day,
        date: r.scheduled_date,
        treatment: r.treatment,
        done: r.completed,
        doneOn: r.completed_date ?? undefined,
        byFarm: r.self_administered ?? false,
      })),
  };
}

function mapBull(b: any): Bull {
  return {
    id: b.id, farmId: b.farm_id, name: b.name,
    code: b.code ?? undefined,
    semenType: b.semen_type ?? undefined,
    active: b.active, notes: b.notes ?? undefined,
  };
}

/** A day in the format the cow page shows her history dates in. */
function dayLabel(iso: string): string {
  return parseLocalDate(iso).toLocaleDateString('en-CA', { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Record AI's warnings, as her history names them. */
const AI_WARNING_NAMES: Record<string, string> = {
  post_calving: 'Under post-calving window',
  do_not_breed: 'Do Not Breed',
  cull: 'Cull',
  pregnant: 'Pregnant',
};

function toHistoryEvents(rows: any[] | undefined, describe: (r: any) => string): HistoryEvent[] {
  if (!Array.isArray(rows)) return [];
  return rows.map((r, i) => ({
    id: String(r.id ?? i),
    date: String(r.date ?? r.insemination_date ?? r.check_date ?? r.calving_date ?? r.completed_date ?? r.scheduled_date ?? r.administered_at ?? '').slice(0, 10),
    detail: describe(r),
  }));
}

// ── Store ─────────────────────────────────────────────────────

/** A farm's KPI page, as the server sends it (/reports/farm-kpis). */
export interface FarmKpis {
  conception: { inseminated: number; pregnant: number; rate: number | null };
  pregnancies_by_month: { month: string; pregnant: number }[];
  by_semen: { semen_type: string; inseminated: number; pregnant: number; rate: number | null }[];
}

export interface HerdKpis {
  pregnancyRate: number | null;
  conceptionRate: number | null;
  servicesPerConception: number | null;
  upcomingCalvings30d: number;
  /** % of the herd culled in the last 12 months (server's KPI report). */
  cullRate: number | null;
}

/** The two person-to-person feeds. Alarms come from the farm owner, Office
 *  Alerts from the administrator — unlike a notification, which the system
 *  generates and addresses to a farm. */
export type MessageChannel = 'alarm' | 'office_alert';

export interface AppMessage {
  id: string;
  channel: MessageChannel;
  senderId: string;
  senderName?: string;
  senderRole?: string;
  recipientId: string;
  farmId?: string;
  farmName?: string;
  cowId?: string;
  cowLabel?: string;
  body: string;
  /** On the Alarms feed: an urgent alarm, or an ordinary note from the farm. */
  kind: 'alarm' | 'note';
  readAt?: string;
  /** The technician tapped Acknowledge; it has left their list. */
  acknowledgedAt?: string;
  createdAt: string;
}

interface ApiMessage {
  id: string; channel: MessageChannel;
  sender_id: string; sender_name?: string | null; sender_role?: string | null;
  recipient_id: string;
  farm_id?: string | null; farm_name?: string | null;
  cow_id?: string | null; cow_label?: string | null;
  body: string; kind?: 'alarm' | 'note'; read_at?: string | null;
  acknowledged_at?: string | null; created_at: string;
}

function mapMessage(m: ApiMessage): AppMessage {
  return {
    id: m.id,
    channel: m.channel,
    senderId: m.sender_id,
    senderName: m.sender_name ?? undefined,
    senderRole: m.sender_role ?? undefined,
    recipientId: m.recipient_id,
    farmId: m.farm_id ?? undefined,
    farmName: m.farm_name ?? undefined,
    cowId: m.cow_id ?? undefined,
    cowLabel: m.cow_label ?? undefined,
    body: m.body,
    kind: m.kind ?? 'alarm',
    readAt: m.read_at ?? undefined,
    acknowledgedAt: m.acknowledged_at ?? undefined,
    createdAt: m.created_at,
  };
}

export interface AppNotification {
  id: string;
  /** Empty only on a notice for one person naming several farms. */
  farmId?: string;
  cowId?: string;
  type: string;
  message: string;
  read: boolean;
  createdAt: string;
  /** A Yes / No question's answer, once given. */
  answer?: 'yes' | 'no';
  /** Still asks its question (unanswered, and not already done). */
  asks?: boolean;
  /** This user is the one asked, and it is still open (the server decides). */
  canAnswer?: boolean;
}

function mapNotification(n: ApiNotification): AppNotification {
  return {
    id: n.id, farmId: n.farm_id ?? undefined, cowId: n.cow_id ?? undefined,
    type: n.type, message: n.message, read: n.read, createdAt: n.created_at,
    answer: n.answer ?? undefined, asks: n.asks ?? false, canAnswer: n.can_answer ?? false,
  };
}

interface AppState {
  farms: Farm[];
  cows: Cow[];
  vets: Vet[];
  /** The technician's day, exactly as the server computed it. */
  worklist: Worklist | null;
  /** Device-local date (YYYY-MM-DD) the worklist was last fetched on. */
  worklistFetchedOn: string | null;
  /** When the server last answered with fresh farms, cows or work list
   *  (offline mode: "last synced"). Null until it has, this session or
   *  in the copy kept on the phone. */
  lastSyncedAt: number | null;
  /** Fill what has not loaded yet from the copy kept on the phone. */
  fillFromCopy: (copy: OfflineCopy) => void;
  notifications: AppNotification[];
  kpis: HerdKpis | null;
  /** Reproduction KPIs per farm — the Reports screen is per farm. */
  kpisByFarm: Record<string, HerdKpis>;
  farmsLoading: boolean;
  cowsLoading: boolean;
  vetsLoading: boolean;
  worklistLoading: boolean;
  notificationsLoading: boolean;
  messages: Record<MessageChannel, AppMessage[]>;
  messagesLoading: boolean;
  unreadMessages: Record<MessageChannel, number>;
  farmsError: string | null;
  cowsError: string | null;
  vetsError: string | null;
  worklistError: string | null;
  /** True when running from bundled demo data (no API configured) */
  demoMode: boolean;

  fetchFarms: () => Promise<void>;
  fetchCows: (farmId?: string) => Promise<void>;
  refreshCow: (id: string) => Promise<void>;
  fetchCowHistory: (id: string) => Promise<void>;
  fetchVets: () => Promise<void>;
  fetchWorklist: () => Promise<void>;
  /** Fetch the worklist if it's missing or from a previous calendar day. */
  ensureWorklist: () => void;
  /** Demo mode only: locally clear an actioned row so the demo stays usable. */
  completeWorklistCowDemo: (reportType: string, cowId: string) => void;
  fetchKpis: (farmId?: string) => Promise<void>;
  fetchNotifications: () => Promise<void>;
  fetchMessages: (channel: MessageChannel) => Promise<void>;
  fetchUnreadMessageCounts: () => Promise<void>;
  sendMessage: (input: {
    channel: MessageChannel; body: string;
    recipientId?: string; farmId?: string; cowId?: string; kind?: 'alarm' | 'note';
  }) => Promise<{ queued: boolean }>;
  markMessageRead: (id: string) => Promise<void>;
  /** "I've seen it and I'll handle it": the alarm leaves the list. */
  /** Acknowledge an alarm, note or Office Alert: off this person's list
   *  (Josh's change requests, Nov 20 and Dec 1). Waits for signal if none. */
  acknowledgeMessage: (id: string) => Promise<{ queued: boolean }>;
  /** Acknowledge a notification: off this person's list (Dec 1). Waits for
   *  signal if none. */
  acknowledgeNotification: (id: string) => Promise<{ queued: boolean }>;
  markNotificationRead: (id: string) => Promise<void>;
  /** Answer a Yes / No notice (dry pen, birth check). Waits for signal if
   *  none. */
  answerNotification: (id: string, answer: 'yes' | 'no') => Promise<{ queued: boolean }>;
  /** One farm's KPI page, keyed by farm id. */
  farmKpis: Record<string, FarmKpis>;
  fetchFarmKpis: (farmId: string) => Promise<void>;
  /** Mark every notification the user can currently see as read. */
  markAllNotificationsRead: () => Promise<void>;
  /** Create or update a farm (admin). Returns the saved farm's id. */
  saveFarm: (input: FarmInput, farmId?: string) => Promise<string>;
  /** Create or update a cow (admin/technician). Returns the saved cow's id,
   *  and whether an edit is waiting for signal (adding a cow needs it). */
  saveCow: (input: CowInput, cowId?: string) => Promise<{ id: string; queued: boolean }>;
  /** Create or update a vet and sync its farm assignments (admin). */
  saveVet: (input: VetInput, vetId?: string) => Promise<string>;
  /** Bulls stocked per farm, keyed by farm id. */
  bulls: Record<string, Bull[]>;
  /** Every farm's bull list at once (offline mode). */
  fetchAllBulls: () => Promise<void>;
  fetchBulls: (farmId: string) => Promise<void>;
  saveBull: (
    farmId: string,
    input: { name: string; code?: string; semenType?: string; notes?: string },
    bullId?: string,
  ) => Promise<void>;
  retireBull: (farmId: string, bullId: string) => Promise<void>;
  /** Day-level visit overrides for a farm. */
  visitAssignments: Record<string, VisitAssignment[]>;
  fetchVisitAssignments: (farmId: string) => Promise<void>;
  setVisitAssignment: (
    farmId: string, visitDate: string, technicianId: string | null, reason?: string,
  ) => Promise<void>;
  clearVisitAssignment: (farmId: string, visitDate: string) => Promise<void>;
  /** Technicians available to assign to a farm (admin only endpoint). */
  technicians: StaffUser[];
  fetchTechnicians: () => Promise<void>;
  /** Every account (admin only) — the People screen. */
  staff: StaffUser[];
  staffLoading: boolean;
  staffError: string | null;
  fetchStaff: () => Promise<void>;
  updateStaffUser: (
    userId: string, patch: { role?: string; farmId?: string; isActive?: boolean },
  ) => Promise<void>;
  /** Admin, Technicians: add one (a working login) or edit one. Returns the id. */
  saveTechnician: (input: TechnicianInput, userId?: string) => Promise<string>;
  /** Admin, Routes: move farms from one technician's route to another's. */
  reassignFarms: (fromId: string, toId: string, farmIds: string[]) => Promise<void>;
  /** Waits for signal if none. */
  addFarmNote: (farmId: string, note: string) => Promise<{ queued: boolean }>;
  reset: () => void;
}

/** Compute KPIs locally from demo data */
function demoKpis(cows: Cow[]): HerdKpis {
  const breedable = cows.filter((c) => !['calf', 'cull', 'sold', 'dead'].includes(c.status));
  const pregnant = cows.filter((c) => ['pregnant', 'dry'].includes(c.status));
  const services = cows.reduce((n, c) => n + c.history.inseminations.length, 0);
  // due within the next 30 days
  const today = new Date();
  const in30 = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 30);
  const upcomingCount = cows.filter((c) => {
    if (!c.dueDate) return false;
    const [y, m, d] = c.dueDate.split('-').map(Number);
    const due = new Date(y, m - 1, d);
    return due >= today && due <= in30;
  }).length;
  return {
    pregnancyRate: breedable.length ? Math.round((pregnant.length / breedable.length) * 100) : null,
    conceptionRate: services ? Math.round((pregnant.length / services) * 100) : null,
    servicesPerConception: pregnant.length ? Number((services / pregnant.length).toFixed(1)) : null,
    upcomingCalvings30d: upcomingCount,
    cullRate: null,
  };
}

/** Synthesize demo notifications from the bundled herd so the screen isn't empty offline */
function demoNotifications(cows: Cow[]): AppNotification[] {
  const items: AppNotification[] = [];
  cows.forEach((c) => {
    if (c.status === 'dry') {
      items.push({
        id: `n-dry-${c.id}`, farmId: c.farmId, cowId: c.id, type: 'dry_off',
        message: `${c.label} has dried off — move her to the dry pen.`,
        read: false, createdAt: c.dryDate ?? '',
      });
    }
    if (c.status === 'fresh') {
      items.push({
        id: `n-fresh-${c.id}`, farmId: c.farmId, cowId: c.id, type: 'calving',
        message: `${c.label} just calved — now Fresh.`,
        read: true, createdAt: c.lastCalvingDate ?? '',
      });
    }
  });
  return items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

const initialData = {
  farms: [] as Farm[],
  cows: [] as Cow[],
  vets: [] as Vet[],
  worklist: null as Worklist | null,
  worklistFetchedOn: null as string | null,
  lastSyncedAt: null as number | null,
  technicians: [] as StaffUser[],
  staff: [] as StaffUser[],
  staffLoading: false,
  staffError: null as string | null,
  visitAssignments: {} as Record<string, VisitAssignment[]>,
  bulls: {} as Record<string, Bull[]>,
  notifications: [] as AppNotification[],
  kpis: null as HerdKpis | null,
  kpisByFarm: {} as Record<string, HerdKpis>,
  farmsLoading: false,
  cowsLoading: false,
  vetsLoading: false,
  worklistLoading: false,
  notificationsLoading: false,
  messages: { alarm: [], office_alert: [] },
  messagesLoading: false,
  unreadMessages: { alarm: 0, office_alert: 0 },
  farmsError: null as string | null,
  cowsError: null as string | null,
  vetsError: null as string | null,
  worklistError: null as string | null,
  demoMode: isDemoMode,
};

export const useAppStore = create<AppState>((set, get) => ({
  ...initialData,

  fetchFarms: async () => {
    if (isDemoMode) {
      set({ farms: demoFarms, farmsError: null, demoMode: true });
      return;
    }
    set({ farmsLoading: true, farmsError: null });
    try {
      const raw = await api.getAll<ApiFarm>('/farms/');
      set({ farms: raw.map(mapFarm), farmsLoading: false, lastSyncedAt: Date.now() });
    } catch (e: any) {
      set({ farmsLoading: false, farmsError: errorMessage(e, 'Could not load farms') });
    }
  },

  fetchCows: async (farmId) => {
    if (isDemoMode) {
      set({ cows: demoCows, cowsError: null, demoMode: true });
      return;
    }
    set({ cowsLoading: true, cowsError: null });
    try {
      const path = farmId ? `/cows/?farm_id=${farmId}` : '/cows/';
      const raw = await api.getAll<ApiCow>(path);
      const fetched = raw.map(mapCow);
      set((s) => ({
        // A farm-scoped fetch merges into the herd — it must never wipe
        // other farms' cows out of the global list.
        cows: farmId
          ? [...s.cows.filter((c) => c.farmId !== farmId), ...fetched]
          : fetched,
        cowsLoading: false,
        lastSyncedAt: Date.now(),
      }));
    } catch (e: any) {
      set({ cowsLoading: false, cowsError: errorMessage(e, 'Could not load cows') });
    }
  },

  refreshCow: async (id) => {
    if (!isApiConfigured) return;
    try {
      const raw = await api.get<ApiCow>(`/cows/${id}`);
      const fresh = mapCow(raw);
      set((s) => ({
        // map() silently dropped a cow that was not already loaded, so a deep
        // link to a newly created cow dead-ended on "Cow not found".
        cows: s.cows.some((c) => c.id === fresh.id)
          ? s.cows.map((c) => (c.id === fresh.id ? { ...c, ...fresh, history: c.history } : c))
          : [...s.cows, fresh],
      }));
    } catch {
      // Leave whatever is cached; the screen shows its own error state.
    }
  },

  fetchCowHistory: async (id) => {
    if (!isApiConfigured) return;
    try {
      const h = await api.get<any>(`/cows/${id}/history`);
      // Who did it (Josh's test doc: her history shows the technician).
      const people: Record<string, string> = h.people ?? {};
      const by = (text: string, ...ids: (string | null | undefined)[]) => {
        const name = ids.map((i) => (i ? people[i] : undefined)).find(Boolean);
        return name ? `${text} · by ${name}` : text;
      };
      const history = {
        // A breeding that went past Record AI's "Are you sure?" keeps a note
        // under it (Josh's change requests, Dec 11).
        inseminations: toHistoryEvents(h.inseminations, (r) =>
          by(`AI — ${r.bull_name ?? 'bull n/a'}${r.semen_type ? ` (${r.semen_type})` : ''}`, r.technician_id))
          .flatMap((e, i) => {
            const went: string[] = h.inseminations[i]?.overridden_warnings ?? [];
            if (went.length === 0) return [e];
            const names = went.map((w) => AI_WARNING_NAMES[w] ?? w).join(', ');
            const plural = went.length > 1 ? 'warnings' : 'warning';
            return [e, { id: `${e.id}-overridden`, date: e.date, detail: `AI recorded – ${names} ${plural} overridden` }];
          }),
        // "Abortion – [date]" (Josh, Dec 11): it ended a pregnancy, so it is
        // listed with her pregnancy checks, newest first.
        pregnancyChecks: [
          ...toHistoryEvents(h.pregnancy_checks, (r) =>
            by(r.result === 'pregnant' ? 'Confirmed pregnant' : 'Open', r.vet_id, r.performed_by_id)),
          ...((h.abortions ?? []) as any[]).map((r) => ({
            id: `abortion-${r.id}`,
            date: String(r.abortion_date),
            detail: by(`Abortion – ${dayLabel(String(r.abortion_date))}`, r.technician_id),
          })),
        ].sort((a, b) => b.date.localeCompare(a.date)),
        // Josh's test results, Nov 5: "state any infections and dates".
        infections: toHistoryEvents(
          (h.pregnancy_checks ?? []).filter((r: any) => r.has_infection),
          (r) => by([r.infection_detail || 'Infection', 'found at pregnancy check', r.notes]
            .filter(Boolean).join(' — '), r.vet_id, r.performed_by_id),
        ),
        vaccinations: toHistoryEvents(h.vaccinations, (r) =>
          by(r.vaccine_name ?? 'Vaccination', r.technician_id)),
        // What she was given, and any bleed: it stopped her protocol. Steps
        // still to come are on her schedule, and a step of a protocol that
        // stopped was never given at all. Newest first by the day it happened;
        // the API sends them by the day they were scheduled.
        treatments: toHistoryEvents(
          (h.needling_records ?? []).filter((r: any) => r.completed || r.bleeding_event),
          (r) => {
            if (!r.completed) return by('Bleeding event', r.technician_id);
            const given = `${r.treatment ?? 'Injection'}${r.protocol_day ? ` (Day ${r.protocol_day})` : ''}`;
            const text = r.bleeding_event ? `${given} — bleeding event` : given;
            return r.self_administered ? `${text} · by the farm` : by(text, r.technician_id);
          },
        ).sort((a, b) => b.date.localeCompare(a.date)),
        calvings: toHistoryEvents(h.calvings, (r) => {
          const sex = r.calf_sex ? `${r.calf_sex} calf` : 'Calving';
          return by(r.still_birth ? `${sex} — stillborn` : sex, r.technician_id);
        }),
      };
      // "Bull Used" is her CURRENT breeding's bull. The cow record carries no
      // bull, so the field always read "—" beside an AI history naming one;
      // the history (newest first) has it.
      const ais: any[] = h.inseminations ?? [];
      const activeProtocol = mapActiveProtocol(h.active_protocol);
      set((s) => ({
        cows: s.cows.map((c) => {
          if (c.id !== id) return c;
          const current = ais.find((a) => a.id === c.lastInseminationId) ?? ais[0];
          return { ...c, history, activeProtocol, bullUsed: current?.bull_name ?? c.bullUsed };
        }),
      }));
    } catch {
      // history stays empty; the profile shows its empty states
    }
  },

  fetchVets: async () => {
    if (isDemoMode) {
      set({ vets: demoVets, vetsError: null, demoMode: true });
      return;
    }
    set({ vetsLoading: true, vetsError: null });
    try {
      const raw = await api.get<ApiVet[]>('/vets/');
      set({ vets: raw.map(mapVet), vetsLoading: false });
    } catch (e: any) {
      set({ vetsLoading: false, vetsError: errorMessage(e, 'Could not load vets') });
    }
  },

  fetchWorklist: async () => {
    // Always the FULL worklist. A farm-scoped fetch here once replaced the
    // whole store slice with a one-farm payload, collapsing the To-Do list and
    // every dashboard count until an unscoped refetch happened.
    const fetchedOn = new Date().toLocaleDateString('en-CA');
    if (isDemoMode) {
      set({ worklist: demoWorklist, worklistFetchedOn: fetchedOn, worklistError: null, demoMode: true });
      return;
    }
    set({ worklistLoading: true, worklistError: null });
    try {
      const raw = await api.get<ApiWorklist>('/reports/worklist');
      set({ worklist: mapWorklist(raw), worklistFetchedOn: fetchedOn, worklistLoading: false,
            lastSyncedAt: Date.now() });
    } catch (e: any) {
      set({ worklistLoading: false, worklistError: errorMessage(e, 'Could not load your work list') });
    }
  },

  fillFromCopy: (copy) =>
    // Only what has not come from the server yet: a load that already
    // succeeded is newer than any copy. Notices and messages are often
    // empty, so "not loaded" is "still the list the store started with".
    set((s) => {
      const fresh = <T,>(now: T, start: T, kept: T | undefined): T =>
        now === start && kept !== undefined ? kept : now;
      return {
        farms: s.farms.length ? s.farms : (copy.farms as Farm[]),
        cows: s.cows.length ? s.cows : (copy.cows as Cow[]),
        worklist: s.worklist ?? (copy.worklist as Worklist | null),
        worklistFetchedOn: s.worklist ? s.worklistFetchedOn : copy.worklistFetchedOn,
        bulls: Object.keys(s.bulls).length ? s.bulls : (copy.bulls as Record<string, Bull[]>),
        lastSyncedAt: s.lastSyncedAt ?? copy.lastSyncedAt,
        notifications: fresh(s.notifications, initialData.notifications,
          copy.notifications as AppNotification[] | undefined),
        messages: {
          alarm: fresh<AppMessage[]>(s.messages.alarm, initialData.messages.alarm,
            copy.messages?.alarm as AppMessage[] | undefined),
          office_alert: fresh<AppMessage[]>(s.messages.office_alert, initialData.messages.office_alert,
            copy.messages?.office_alert as AppMessage[] | undefined),
        },
        unreadMessages: fresh(s.unreadMessages, initialData.unreadMessages, copy.unreadMessages),
        technicians: fresh(s.technicians, initialData.technicians,
          copy.technicians as StaffUser[] | undefined),
      };
    }),

  ensureWorklist: () => {
    const { worklist, worklistFetchedOn, worklistLoading, fetchWorklist } = get();
    // Compare against the DEVICE date the payload was fetched on, not the
    // server's payload date — a server in another timezone would never match
    // the device's calendar and every check would refetch forever.
    const today = new Date().toLocaleDateString('en-CA');
    if (!worklistLoading && (!worklist || worklistFetchedOn !== today)) fetchWorklist();
  },

  completeWorklistCowDemo: (reportType, cowId) =>
    // Demo mode has no API to record against; this keeps the bundled demo
    // interactive by removing the actioned row the way a refetch would.
    set((s) => {
      if (!s.worklist) return s;
      const farms = s.worklist.farms.map((farm) => {
        const reports = farm.reports
          .map((r) =>
            r.type === reportType
              ? { ...r, cows: r.cows.filter((c) => c.cowId !== cowId) }
              : r,
          )
          .map((r) => ({ ...r, count: r.cows.length }))
          .filter((r) => r.cows.length > 0);
        const totalCows = new Set(
          reports.filter((r) => r.isWorkReport).flatMap((r) => r.cows.map((c) => c.cowId)),
        ).size;
        return { ...farm, reports, totalCows };
      });
      return { worklist: { ...s.worklist, farms } };
    }),

  fetchKpis: async (farmId) => {
    const store = (k: HerdKpis) =>
      farmId
        ? set((s) => ({ kpisByFarm: { ...s.kpisByFarm, [farmId]: k } }))
        : set({ kpis: k });

    if (isDemoMode) {
      store(demoKpis(farmId ? demoCows.filter((c) => c.farmId === farmId) : demoCows));
      return;
    }
    try {
      // /reports/herd-summary returns ONE ROW PER FARM. This used to read the
      // response as a single object, so `pregnancy_rate` was undefined and
      // every KPI rendered "—" against the real API — the demo path masked it.
      // The backend also reports rates as fractions (0.45) while the demo path
      // and the UI use percentages, so they are converted here, once.
      const scope = farmId ? `?farm_id=${farmId}` : '';
      // The cull rate is only in the full KPI report, which works it out over
      // the whole scope (one farm, or every farm the caller can see). It is
      // the heavier call; if it fails the cull rate reads "—" and the other
      // four figures still show.
      const [rows, cullRate] = await Promise.all([
        api.get<ApiHerdSummary[]>(`/reports/herd-summary${scope}`),
        api.get<{ outcomes?: { cull_rate?: { value: number | null } } }>(`/reports/kpis${scope}`)
          .then((r) => r.outcomes?.cull_rate?.value ?? null, () => null),
      ]);
      const pct = (v: number | null | undefined) => (v == null ? null : Math.round(v * 100));
      const toKpis = (r: ApiHerdSummary): HerdKpis => ({
        pregnancyRate: pct(r.pregnancy_rate),
        conceptionRate: pct(r.conception_rate),
        servicesPerConception: r.services_per_conception ?? null,
        upcomingCalvings30d: r.upcoming_calvings_30d ?? 0,
        cullRate,
      });
      if (farmId) {
        const row = rows.find((r) => r.farm_id === farmId) ?? rows[0];
        if (row) store(toKpis(row));
      } else if (rows.length === 1) {
        store(toKpis(rows[0]));
      } else {
        // Multi-farm scope (admin). Rates cannot be averaged, but two of the
        // four figures CAN be rebuilt honestly from what the rows carry:
        //  - pregnancy rate, from the same counts the backend uses per farm;
        //  - upcoming calvings, which is a count and simply sums.
        // Conception and services-per-conception need numerators the response
        // does not include, so system-wide they stay null and the dashboard
        // says where to find them.
        const sum = (k: keyof ApiHerdSummary) =>
          rows.reduce((n, r) => n + (Number(r[k]) || 0), 0);
        const breeding = sum('open') + sum('needling') + sum('inseminated')
          + sum('pregnant') + sum('dry') + sum('fresh');
        set({
          kpis: {
            pregnancyRate: breeding ? Math.round(((sum('pregnant') + sum('dry')) / breeding) * 100) : null,
            conceptionRate: null,
            servicesPerConception: null,
            upcomingCalvings30d: sum('upcoming_calvings_30d'),
            cullRate,
          },
        });
      }
    } catch {
      // KPI strip renders placeholders when unavailable
    }
  },

  fetchMessages: async (channel) => {
    if (isDemoMode) {
      set((st) => ({ messages: { ...st.messages, [channel]: demoMessages(channel) } }));
      return;
    }
    set({ messagesLoading: true });
    try {
      const raw = await api.get<ApiMessage[]>(`/messages/?channel=${channel}`);
      set((st) => {
        // Written with no signal and not sent yet: the server does not have
        // them, so they stay at the top until they go.
        const waiting = new Set(useOutbox.getState().items.map((i) => i.key));
        const unsent = st.messages[channel].filter((m) => waiting.has(m.id));
        return {
          messages: { ...st.messages, [channel]: [...unsent, ...raw.map(mapMessage)] },
          messagesLoading: false,
        };
      });
    } catch {
      set({ messagesLoading: false });
    }
  },

  fetchUnreadMessageCounts: async () => {
    if (isDemoMode) {
      // Count what is actually unread, or the badge disagrees with the feed
      // it opens — one of the canned alarms is already read.
      const unread = (c: MessageChannel) =>
        demoMessages(c).filter((m) => !('readAt' in m && m.readAt)).length;
      set({ unreadMessages: { alarm: unread('alarm'), office_alert: unread('office_alert') } });
      return;
    }
    try {
      const counts = await api.get<{ alarm: number; office_alert: number }>(
        '/messages/unread-counts',
      );
      set({ unreadMessages: counts });
    } catch {
      // Badges are decoration; a failed count must not blank the dashboard.
    }
  },

  sendMessage: async ({ channel, body, recipientId, farmId, cowId, kind }) => {
    if (isDemoMode) return { queued: false };
    // With no signal it waits like a record (Josh's change requests, Dec 1),
    // and shows in the feed as waiting to send (under the waiting save's key).
    const what = channel === 'office_alert' ? 'Office Alert' : kind === 'note' ? 'Note' : 'Alarm';
    const sent = await saveOutcome<ApiMessage>({
      path: '/messages/', label: `${what} — ${body.slice(0, 40)}`,
      body: {
        channel, body, recipient_id: recipientId, farm_id: farmId, cow_id: cowId,
        kind: kind ?? 'alarm',
      },
    });
    let message: AppMessage;
    if (sent.data) {
      message = mapMessage(sent.data);
    } else {
      // Lazily: the auth store imports this one.
      const me = require('@/store/useAuthStore').useAuthStore.getState().user;
      // A farm writes about its own farm whether or not it says so (the server's rule).
      const farm = get().farms.find((f) => f.id === (farmId ?? (me?.role === 'farm' ? me?.farm_id : undefined)));
      message = {
        id: sent.key ?? '', channel, senderId: me?.id ?? '', senderName: me?.name,
        senderRole: me?.role, recipientId: recipientId ?? '', farmId: farm?.id,
        farmName: farm?.name, cowId, body: body.trim(),
        kind: channel === 'alarm' ? kind ?? 'alarm' : 'alarm',
        createdAt: new Date().toISOString(),
      };
    }
    set((st) => ({
      messages: { ...st.messages, [channel]: [message, ...st.messages[channel]] },
    }));
    return { queued: sent.queued };
  },

  markMessageRead: async (id) => {
    // Optimistic: the badge should drop the moment it is opened, and the
    // request only confirms it.
    const now = new Date().toISOString();
    set((st) => {
      const next = { ...st.messages };
      let channel: MessageChannel | null = null;
      (Object.keys(next) as MessageChannel[]).forEach((key) => {
        next[key] = next[key].map((m) => {
          if (m.id !== id || m.readAt) return m;
          // An alarm's badge counts until it is acknowledged, not read.
          if (key === 'office_alert') channel = key;
          return { ...m, readAt: now };
        });
      });
      if (!channel) return { messages: next };
      return {
        messages: next,
        unreadMessages: {
          ...st.unreadMessages,
          [channel]: Math.max(0, st.unreadMessages[channel] - 1),
        },
      };
    });
    if (isDemoMode) return;
    try {
      await api.patch(`/messages/${id}/read`, {});
    } catch {
      // Left marked read locally; the next fetch reconciles it.
    }
  },

  acknowledgeMessage: async (id) => {
    const channel: MessageChannel | undefined =
      get().messages.alarm.some((m) => m.id === id) ? 'alarm'
        : get().messages.office_alert.some((m) => m.id === id) ? 'office_alert' : undefined;
    const message = channel ? get().messages[channel].find((m) => m.id === id) : undefined;
    let queued = false;
    if (!isDemoMode) {
      queued = (await saveOutcome({
        path: `/messages/${id}/acknowledge`, body: {},
        label: `Acknowledge — ${(message?.body ?? 'message').slice(0, 40)}`,
      })).queued;
    }
    if (!channel) return { queued };
    // It leaves the list and the badge (the server says the same on refetch).
    // An alarm counted until acknowledged; an Office Alert until read.
    const counted = channel === 'alarm' || !message?.readAt;
    set((st) => ({
      messages: { ...st.messages, [channel]: st.messages[channel].filter((m) => m.id !== id) },
      unreadMessages: counted
        ? { ...st.unreadMessages, [channel]: Math.max(0, st.unreadMessages[channel] - 1) }
        : st.unreadMessages,
    }));
    return { queued };
  },

  acknowledgeNotification: async (id) => {
    const notice = get().notifications.find((n) => n.id === id);
    let queued = false;
    if (!isDemoMode) {
      queued = (await saveOutcome({
        path: `/notifications/${id}/acknowledge`, body: {},
        label: `Acknowledge — ${(notice?.message ?? 'notification').slice(0, 40)}`,
      })).queued;
    }
    set((st) => ({ notifications: st.notifications.filter((n) => n.id !== id) }));
    return { queued };
  },

  answerNotification: async (id, answer) => {
    if (!isApiConfigured) return { queued: false };
    // A Yes / No in a barn with no signal waits like any record (Josh's change
    // requests, Dec 1). Filed under her cow, so the calving recorded after a
    // Yes is sent after it: once she has calved the question is closed.
    const notice = get().notifications.find((n) => n.id === id);
    const what = notice?.type === 'birth_check' ? 'Birth check answer'
      : notice?.type === 'dry_pen' ? 'Dry pen answer' : 'Answer';
    const cow = notice?.cowId ? get().cows.find((c) => c.id === notice.cowId) : undefined;
    const sent = await saveOutcome<ApiNotification>({
      path: `/notifications/${id}/answer`, body: { answer }, cowId: notice?.cowId,
      label: `${what} — ${cow?.label ?? (notice?.message ?? '').slice(0, 40)}`,
    });
    set((s) => ({
      notifications: s.notifications.map((n) => {
        if (n.id !== id) return n;
        return sent.data ? mapNotification(sent.data) : { ...n, answer, canAnswer: false, read: true };
      }),
    }));
    return { queued: sent.queued };
  },

  farmKpis: {},
  fetchFarmKpis: async (farmId) => {
    if (!isApiConfigured) return;
    const k = await api.get<FarmKpis>(`/reports/farm-kpis?farm_id=${farmId}`);
    set((s) => ({ farmKpis: { ...s.farmKpis, [farmId]: k } }));
  },

  fetchNotifications: async () => {
    if (isDemoMode) {
      set({ notifications: demoNotifications(get().cows.length ? get().cows : demoCows) });
      return;
    }
    set({ notificationsLoading: true });
    try {
      const raw = await api.get<ApiNotification[]>('/notifications/');
      set({ notifications: raw.map(mapNotification), notificationsLoading: false });
    } catch {
      set({ notificationsLoading: false });
    }
  },

  markNotificationRead: async (id) => {
    // Optimistic — the badge shouldn't lag the tap.
    const wasRead = get().notifications.find((n) => n.id === id)?.read;
    set((s) => ({
      notifications: s.notifications.map((n) => (n.id === id ? { ...n, read: true } : n)),
    }));
    if (!isApiConfigured) return;
    try {
      await api.patch(`/notifications/${id}/read`, {});
    } catch {
      // Put it back. Leaving it optimistically read meant the row faded, then
      // silently returned to unread on the next refetch with no explanation —
      // which reads as the app losing track of what you have seen.
      if (!wasRead) {
        set((s) => ({
          notifications: s.notifications.map((n) => (n.id === id ? { ...n, read: false } : n)),
        }));
      }
    }
  },

  markAllNotificationsRead: async () => {
    // Only what the user can actually see: clearing notifications they have
    // filtered out of view would be acting on their behalf without showing
    // them what was cleared.
    const prefs = useSettingsStore.getState().notifications;
    const targets = get().notifications.filter(
      (n) => !n.read && notificationTypeEnabled(n.type, prefs),
    );
    if (targets.length === 0) return;

    const ids = new Set(targets.map((n) => n.id));
    set((s) => ({
      notifications: s.notifications.map((n) => (ids.has(n.id) ? { ...n, read: true } : n)),
    }));
    if (!isApiConfigured) return;
    try {
      await Promise.all(
        targets.map((n) => api.patch(`/notifications/${n.id}/read`, {})),
      );
    } catch {
      await get().fetchNotifications();
    }
  },

  saveFarm: async (input, farmId) => {
    if (!isApiConfigured) throw new Error('Demo mode — connect the API to save farms.');
    // snake_case at the boundary, exactly like the read mappers.
    const body = {
      name: input.name,
      owner_name: input.ownerName,
      address: input.address || null,
      city: input.city || null,
      province: input.province || null,
      postal_code: input.postalCode || null,
      phone: input.phone || null,
      email: input.email || null,
      herd_size: input.herdSize,
      assigned_technician_id: input.assignedTechnicianId ?? null,
      visit_weekdays: input.visitWeekdays,
      self_inject_needling: input.selfInjectNeedling ?? false,
      self_vaccinate: input.selfVaccinate ?? false,
      auto_dry_off: input.autoDryOff,
      auto_calving: input.autoCalving,
      breed_after_calving_days: input.breedAfterCalvingDays,
      notes: input.notes || null,
    };
    const saved = farmId
      ? await api.patch<ApiFarm>(`/farms/${farmId}`, body)
      : await api.post<ApiFarm>('/farms/', body);
    // Refetch rather than splicing the response in: the list carries computed
    // counts (cow_count, pregnant_count) this payload doesn't recompute.
    await get().fetchFarms();
    return saved.id;
  },

  saveCow: async (input, cowId) => {
    if (!isApiConfigured) throw new Error('Demo mode — connect the API to save cows.');
    const common = {
      // The name is editable, unlike the tag: a farm can start naming a cow
      // it has had for years, or correct a spelling, without her identity
      // moving.
      name: input.name || null,
      ear_tag: input.earTag || null,
      breed: input.breed || null,
      date_of_birth: input.dateOfBirth || null,
      lactation_number: input.lactationNumber,
      notes: input.notes || null,
      sire: input.sire || null,
      maternal_sire: input.maternalSire || null,
      do_not_breed: input.doNotBreed ?? false,
      herd_id: input.herdId || null,
    };
    let savedId: string;
    if (cowId) {
      // A cow never changes farm or ear tag by edit — moving one is a transfer,
      // and the ear tag is her identity. PATCH deliberately omits both.
      // An edit waits for signal like any record (Josh's change requests,
      // Dec 1: "the app must allow edits with no signal"); her record on this
      // phone shows it at once.
      const current = get().cows.find((c) => c.id === cowId);
      const sent = await saveOutcome<ApiCow>({
        method: 'PATCH', path: `/cows/${cowId}`, body: common, cowId,
        label: `Cow details — ${current?.label ?? input.name ?? input.earTag ?? ''}`,
      });
      if (sent.queued) {
        set((s) => ({
          cows: s.cows.map((c) => (c.id !== cowId ? c : {
            ...c,
            name: input.name || undefined,
            // The server's label rule (Cow.label): both when she has both.
            label: input.name && c.earTag ? `${input.name} (${c.earTag})` : input.name || c.earTag || c.label,
            breed: input.breed || '',
            dateOfBirth: input.dateOfBirth || '',
            lactationNumber: input.lactationNumber,
            notes: input.notes || undefined,
            sire: input.sire || undefined,
            maternalSire: input.maternalSire || undefined,
            doNotBreed: input.doNotBreed ?? false,
            herdId: c.herdId ?? (input.herdId || undefined),
          })),
        }));
        return { id: cowId, queued: true };
      }
      savedId = cowId;
    } else {
      // Added with no signal too (Josh's change requests, Dec 1): the phone
      // names her, so what is recorded on her before she is sent waits behind
      // her. The server's two refusals are checked here first, on this phone's
      // copy of the herd, since with no signal they would only come at sync.
      if (!canTry()) {
        const herd = get().cows.filter((c) => c.farmId === input.farmId);
        const tag = input.earTag?.trim();
        if (tag && !input.allowSharedTag && herd.some((c) => c.earTag === tag)) {
          throw new ApiError(`Ear tag '${tag}' already exists on this farm`, 409);
        }
        if (input.herdId && herd.some((c) => c.herdId === input.herdId)) {
          throw new ApiError(`ID '${input.herdId}' is already on this farm`, 409);
        }
      }
      const newId = randomUUID();
      // The server's label rule (Cow.label): both when she has both.
      const label = input.name && input.earTag
        ? `${input.name} (${input.earTag})` : input.name || input.earTag || '';
      const sent = await saveOutcome<ApiCow>({
        path: '/cows/', cowId: newId, label: `New cow — ${label}`,
        body: {
          ...common, id: newId, ear_tag: input.earTag, farm_id: input.farmId,
          sex: input.sex ?? 'female',
          allow_shared_tag: input.allowSharedTag ?? false,
        },
      });
      if (sent.queued) {
        // As the server makes her: a calf until her date of birth moves her on.
        const local = mapCow({
          id: newId, label, ear_tag: input.earTag ?? null, name: input.name ?? null,
          herd_id: input.herdId ?? null, farm_id: input.farmId,
          farm_name: get().farms.find((f) => f.id === input.farmId)?.name,
          status: 'calf', breed: input.breed || undefined,
          date_of_birth: input.dateOfBirth || undefined,
          lactation_number: input.lactationNumber, notes: input.notes || null,
          sire: input.sire || null, maternal_sire: input.maternalSire || null,
          do_not_breed: input.doNotBreed ?? false, health_status: 'healthy',
        });
        set((s) => ({ cows: [...s.cows, local] }));
        return { id: newId, queued: true };
      }
      savedId = newId;
    }
    await get().fetchCows();
    // What is on her record decides which reports she is on. Only the cows
    // were refetched, so a heifer marked Do Not Breed stayed on the Insemination
    // Program until a pull-to-refresh (Josh's test results, Nov 5, row 64).
    get().fetchWorklist();
    return { id: savedId, queued: false };
  },

  saveVet: async (input, vetId) => {
    if (!isApiConfigured) throw new Error('Demo mode — connect the API to save vets.');
    const body = {
      name: input.name,
      clinic: input.clinic || null,
      phone: input.phone || null,
      email: input.email || null,
    };
    const saved = vetId
      ? await api.patch<{ id: string; farm_ids: string[] }>(`/vets/${vetId}`, body)
      : await api.post<{ id: string; farm_ids: string[] }>('/vets/', body);

    // Assignments are their own endpoints, so diff rather than replace:
    // re-posting an existing one is a 409.
    const before = new Set(saved.farm_ids ?? []);
    const after = new Set(input.farmIds);
    for (const farmId of after) {
      if (!before.has(farmId)) await api.post(`/vets/${saved.id}/assign/${farmId}`, {});
    }
    for (const farmId of before) {
      if (!after.has(farmId)) await api.delete(`/vets/${saved.id}/assign/${farmId}`);
    }
    await get().fetchVets();
    return saved.id;
  },

  fetchAllBulls: async () => {
    // Offline mode: every farm's list at start, so an insemination can be
    // recorded with no signal on any farm, not only the ones opened online.
    if (!isApiConfigured || isDemoMode) return;
    try {
      const raw = await api.get<any[]>('/bulls/');
      const byFarm: Record<string, Bull[]> = {};
      for (const b of raw) (byFarm[b.farm_id] ??= []).push(mapBull(b));
      set({ bulls: byFarm });
    } catch {
      // Each form still loads its own farm's list when it opens.
    }
  },

  fetchBulls: async (farmId) => {
    if (!isApiConfigured) return;
    try {
      const raw = await api.get<any[]>(`/bulls/farm/${farmId}`);
      set((s) => ({
        bulls: {
          ...s.bulls,
          [farmId]: raw.map(mapBull),
        },
      }));
    } catch {
      // Non-fatal, but the AI form needs the list: its only other route is
      // adding the bull from the form, which needs the network too.
    }
  },

  saveBull: async (farmId, input, bullId) => {
    const body = {
      name: input.name,
      code: input.code || null,
      semen_type: input.semenType || null,
      notes: input.notes || null,
    };
    if (bullId) await api.patch(`/bulls/${bullId}`, body);
    else await api.post(`/bulls/farm/${farmId}`, body);
    await get().fetchBulls(farmId);
  },

  retireBull: async (farmId, bullId) => {
    // Retire, never delete: past inseminations reference the bull.
    await api.patch(`/bulls/${bullId}`, { active: false });
    await get().fetchBulls(farmId);
  },

  fetchVisitAssignments: async (farmId) => {
    if (!isApiConfigured) return;
    try {
      const raw = await api.get<any[]>(`/farms/${farmId}/visit-assignments`);
      set((s) => ({
        visitAssignments: {
          ...s.visitAssignments,
          [farmId]: raw.map((a) => ({
            farmId: a.farm_id,
            visitDate: a.visit_date,
            assignedTechnicianId: a.assigned_technician_id ?? undefined,
            assignedTechnicianName: a.assigned_technician_name ?? undefined,
            reason: a.reason ?? undefined,
          })),
        },
      }));
    } catch {
      // Non-fatal: the farm screen still works without the override list.
    }
  },

  setVisitAssignment: async (farmId, visitDate, technicianId, reason) => {
    await api.put(`/farms/${farmId}/visit-assignments`, {
      visit_date: visitDate,
      assigned_technician_id: technicianId,
      reason: reason || null,
    });
    await get().fetchVisitAssignments(farmId);
    await get().fetchWorklist();
  },

  clearVisitAssignment: async (farmId, visitDate) => {
    await api.delete(`/farms/${farmId}/visit-assignments/${visitDate}`);
    await get().fetchVisitAssignments(farmId);
    await get().fetchWorklist();
  },

  fetchStaff: async () => {
    if (isDemoMode) {
      set({ staff: [] });
      return;
    }
    set({ staffLoading: true, staffError: null });
    try {
      const raw = await api.get<any[]>('/users/');
      set({
        staff: raw.map((u) => ({
          id: u.id, name: u.name, email: u.email, role: u.role,
          farmId: u.farm_id ?? undefined,
          farmName: u.farm_name ?? undefined,
          phone: u.phone ?? undefined,
          employeeId: u.employee_id ?? undefined,
          region: u.region ?? undefined,
          isActive: u.is_active !== false,
        })),
        staffLoading: false,
      });
    } catch (e: any) {
      // An empty list here reads as "no accounts exist", which is a different
      // and much more alarming statement than "could not load".
      set({ staffLoading: false, staffError: errorMessage(e, 'Could not load people') });
    }
  },

  updateStaffUser: async (userId, patch) => {
    await api.patch(`/users/${userId}`, {
      ...(patch.role !== undefined ? { role: patch.role } : {}),
      ...(patch.isActive !== undefined ? { is_active: patch.isActive } : {}),
      // Explicit null clears the farm when the role is no longer Farm Manager.
      ...(patch.role === 'farm' ? { farm_id: patch.farmId ?? null } : { farm_id: null }),
    });
    await get().fetchStaff();
    // A farm manager's scope changed, so anything farm-scoped may differ.
    await get().fetchFarms();
  },

  saveTechnician: async (input, userId) => {
    if (!isApiConfigured) throw new Error('Demo mode — connect the API to manage technicians.');
    const body = {
      name: input.name,
      email: input.email,
      phone: input.phone || null,
      employee_id: input.employeeId || null,
      region: input.region || null,
    };
    const saved = userId
      ? await api.patch<{ id: string }>(`/users/${userId}`, body)
      : await api.post<{ id: string }>('/users/technicians', { ...body, password: input.password });
    await get().fetchStaff();
    // The farm form's technician picker reads this list.
    get().fetchTechnicians();
    return saved.id;
  },

  reassignFarms: async (fromId, toId, farmIds) => {
    if (!isApiConfigured) throw new Error('Demo mode — connect the API to change routes.');
    await api.post('/farms/reassign', {
      farm_ids: farmIds, from_technician_id: fromId, to_technician_id: toId,
    });
    // Who a farm belongs to decides every route and to-do list.
    await get().fetchFarms();
    get().fetchWorklist();
  },

  fetchTechnicians: async () => {
    if (isDemoMode) {
      set({ technicians: [] });
      return;
    }
    try {
      const raw = await api.get<
        { id: string; name: string; email: string; role: string; is_active?: boolean }[]
      >('/users/?role=technician');
      // Only accounts an admin has approved can actually be assigned a farm —
      // assigning one to a pending account leaves the farm with a technician
      // who cannot sign in.
      set({
        technicians: raw
          .filter((u) => u.is_active !== false)
          .map((u) => ({
            id: u.id, name: u.name, email: u.email, role: u.role, isActive: true,
          })),
      });
    } catch {
      // Keep the list from before: with no signal the admin can still pick a
      // technician for an Office Alert, which waits to send. Never loaded,
      // it stays empty and the farm form still saves without a picker.
    }
  },

  addFarmNote: async (farmId, note) => {
    // Appending happens SERVER-side (POST /farms/{id}/notes).
    //
    // Two bugs came from doing it here. It used to PATCH /farms, which is
    // admin-only, so a technician's note 403'd. And read-merge-write is a
    // lost update: two notes written close together kept only the last one,
    // because both merged onto the same stale copy of a single text column.
    if (isDemoMode) {
      const existing = get().farms.find((f) => f.id === farmId)?.notes?.[0];
      const merged = existing ? `${note}\n${existing}` : note;
      set((s) => ({
        farms: s.farms.map((f) => (f.id === farmId ? { ...f, notes: [merged] } : f)),
      }));
      return { queued: false };
    }
    // With no signal it waits like a record (Josh's change requests, Dec 1).
    const farm = get().farms.find((f) => f.id === farmId);
    const sent = await saveOutcome({
      path: `/farms/${farmId}/notes`, body: { note },
      label: `Farm note — ${farm?.name ?? note.slice(0, 40)}`,
    });
    if (sent.queued) {
      // As the server writes it: dated, after the notes before it.
      const entry = `[${todayISO()}] ${note.trim()}`;
      const existing = farm?.notes?.[0];
      set((s) => ({
        farms: s.farms.map((f) => (f.id === farmId
          ? { ...f, notes: [existing ? `${existing}\n${entry}` : entry] } : f)),
      }));
      return { queued: true };
    }
    await get().fetchFarms();
    return { queued: false };
  },

  reset: () => set({ ...initialData, demoMode: isDemoMode }),
}));

// ── Selectors ─────────────────────────────────────────────────

export const farmById = (s: AppState, id: string) => s.farms.find((f) => f.id === id);
export const cowById = (s: AppState, id: string) => s.cows.find((c) => c.id === id);
export const cowsByFarm = (s: AppState, farmId: string) => s.cows.filter((c) => c.farmId === farmId);
export const vetById = (s: AppState, id: string) => s.vets.find((v) => v.id === id) ?? null;

export const staffById = (s: AppState, id: string) => s.staff.find((u) => u.id === id) ?? null;

/** Every technician, approved or waiting, by name (Admin, Technicians and Routes). */
export const allTechnicians = (s: AppState) => s.staff.filter((u) => u.role === 'technician');

/** The farms on a technician's standing route, by name. */
export const farmsOnRoute = (s: AppState, technicianId: string) =>
  s.farms
    .filter((f) => f.assignedTechnicianId === technicianId)
    .sort((a, b) => a.name.localeCompare(b.name));

/**
 * The vet covering a farm.
 *
 * Coverage is stored on the vet (`farmIds`), not on the farm, so looking one
 * up by `farm.vetId` could never match — that field is always ''. The farm
 * profile's vet card was therefore empty on every real farm.
 */
export const vetForFarm = (s: AppState, farmId: string) =>
  s.vets.find((v) => v.farmIds.includes(farmId)) ?? null;

/**
 * "Upcoming Activities" for a farm, derived from the herd's own dates.
 *
 * There is no activity feed on the server and `mapFarm` hardcoded an empty
 * array, so both the farm profile and the farm portal's dashboard showed
 * "Nothing scheduled" no matter what was happening on the farm. These are the
 * dates already stored on each cow: when she is due to calve, and when she is
 * due to be dried off. Nearest first.
 */
export const farmUpcomingActivities = (
  cows: Cow[],
  farmId: string,
  limit = 6,
): Farm['upcomingActivities'] => {
  const today = todayISO();
  const out: Farm['upcomingActivities'] = [];

  for (const cow of cows) {
    if (cow.farmId !== farmId) continue;
    // Dry-off comes before calving in a pregnancy, and a cow already dry has
    // nothing left to schedule there.
    if (cow.dryDate && cow.dryDate >= today && cow.status !== 'dry') {
      out.push({
        id: `dry-${cow.id}`, icon: 'dry',
        label: `Dry off ${cow.label}`, date: cow.dryDate,
      });
    }
    if (cow.dueDate && cow.dueDate >= today) {
      out.push({
        id: `calving-${cow.id}`, icon: 'calving',
        label: `${cow.label} due to calve`, date: cow.dueDate,
      });
    }
  }

  return out.sort((a, b) => a.date.localeCompare(b.date)).slice(0, limit);
};

/**
 * Unread notifications the user would actually SEE.
 *
 * This counted everything, including types the user had switched off in
 * Settings, so the badge promised unread items that the notifications screen
 * then filtered away — a count you can never clear.
 */
export const unreadNotificationCount = (s: AppState) =>
  s.notifications.filter(
    (n) => !n.read
      && notificationTypeEnabled(n.type, useSettingsStore.getState().notifications),
  ).length;

/** API already scopes by role, so just return all cows */
export const visibleCows = (s: AppState) => s.cows;

/** "ID 90066" when her DairyComp ID is not just her tag again — how two
 *  animals on one tag are told apart in a list. */
export const herdIdLabel = (c: { herdId?: string; earTag?: string }): string | null =>
  c.herdId && c.herdId !== c.earTag ? `ID ${c.herdId}` : null;

/** "Maternal Sire Bayonet" when `query` found her by a sire, else null -- so a
 *  search result says why she is there (Josh's test results, Nov 5). */
export function sireMatch(c: Cow, query: string): string | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  if (c.sire?.toLowerCase().includes(q)) return `Sire ${c.sire}`;
  if (c.maternalSire?.toLowerCase().includes(q)) return `Maternal Sire ${c.maternalSire}`;
  return null;
}

/** API already scopes by role, so just return all farms */
export const visibleFarms = (s: AppState) => s.farms;

export interface HerdSummary {
  total: number; pregnant: number; open: number;
  dry: number; dnb: number; fresh: number; cull: number; heat: number;
  inseminated: number; needling: number;
  /** Milk Cycle: in milk from calving until dry-off. */
  milking: number;
}

export const summarize = (list: Cow[]): HerdSummary => ({
  // Milk Cycle (Master Structure): derived server-side, never recomputed here.
  milking: list.filter((c) => c.isMilking).length,
  total: list.filter((c) => !['sold', 'dead'].includes(c.status)).length,
  pregnant: list.filter((c) => c.status === 'pregnant').length,
  open: list.filter((c) => c.status === 'open').length,
  dry: list.filter((c) => c.status === 'dry').length,
  dnb: list.filter((c) => c.status === 'dnb').length,
  fresh: list.filter((c) => c.status === 'fresh').length,
  cull: list.filter((c) => c.status === 'cull').length,
  inseminated: list.filter((c) => c.status === 'inseminated').length,
  needling: list.filter((c) => c.status === 'needling').length,
  heat: list.filter((c) => c.inHeat).length,
});

// ── Worklist selectors ───────────────────────────────────────
// Pure reads over the server's payload. None of these decide which cows belong
// on a report — that rule lives in the backend catalog and only there.

/** Farms on the technician's route today, in server order (busiest first). */
export const worklistFarms = (s: AppState): WorklistFarm[] => s.worklist?.farms ?? [];

/** Farms he should actually walk into — reassigned/skipped days excluded. */
export const farmsToVisit = (s: AppState): WorklistFarm[] =>
  worklistFarms(s).filter((f) => f.schedule === 'visit_today' || f.schedule === 'covering');

export const farmWorklist = (s: AppState, farmId?: string): WorklistFarm | undefined =>
  farmId ? worklistFarms(s).find((f) => f.farmId === farmId) : undefined;

/** Work reports with cows at this farm — layer 2 of the To-Do list. */
export const farmWorkReports = (s: AppState, farmId?: string): WorklistReport[] =>
  (farmWorklist(s, farmId)?.reports ?? []).filter((r) => r.isWorkReport);

/** Total cows needing work today across the farms he is visiting. */
export const worklistTotal = (s: AppState): number =>
  farmsToVisit(s).reduce((n, f) => n + f.totalCows, 0);

/**
 * One report merged across every farm — the Reports hub and any unscoped report
 * screen. Counts stay consistent with the per-farm view because both come from
 * the same rows.
 */
export function mergedReports(s: AppState): WorklistReport[] {
  const byType = new Map<string, WorklistReport>();
  const farmCount = new Map<string, number>();
  for (const farm of worklistFarms(s)) {
    for (const report of farm.reports) {
      farmCount.set(report.type, (farmCount.get(report.type) ?? 0) + 1);
      const existing = byType.get(report.type);
      if (existing) {
        existing.cows = [...existing.cows, ...report.cows];
        existing.count = existing.cows.length;
        // The per-farm subtitle ("3 cows require injection") is wrong for a
        // merged list — restate it over the merged rows.
        existing.subtitle = `${existing.count} ${existing.count === 1 ? 'cow' : 'cows'} across ${
          farmCount.get(report.type)
        } farms`;
      } else {
        byType.set(report.type, { ...report, cows: [...report.cows] });
      }
    }
  }
  return [...byType.values()];
}

export const reportFromWorklist = (
  s: AppState,
  type: string,
  farmId?: string,
): WorklistReport | undefined =>
  farmId
    ? farmWorklist(s, farmId)?.reports.find((r) => r.type === type)
    : mergedReports(s).find((r) => r.type === type);

export interface PregnancyCounts {
  /** On the Pregnancy Report (day 30+). */
  due: number;
  /** Past the Pregnancy Check Warning threshold (day 50+). */
  warning: number;
}

/**
 * Pregnancy-check counts for a farm, or the whole scope when no farm is given.
 *
 * Derived from the work list rather than re-deriving "day 30 / day 50" here:
 * those thresholds are the backend catalog's, and a second copy in the client
 * is how the vet's dashboard and the vet's report end up disagreeing.
 */
export function pregnancyCounts(s: AppState, farmId?: string): PregnancyCounts {
  const report = reportFromWorklist(s, 'pregnancy-check', farmId);
  const cows = report?.cows ?? [];
  return { due: cows.length, warning: cows.filter((c) => c.overdue).length };
}
