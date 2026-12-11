export type CowStatus =
  | 'calf' | 'heifer' | 'fresh' | 'open' | 'needling'
  | 'inseminated' | 'pregnant' | 'dry' | 'dnb' | 'calving' | 'cull'
  | 'sold' | 'dead';

export type HealthStatus = 'healthy' | 'sick';

export interface HistoryEvent {
  id: string;
  date: string; // ISO
  detail: string;
}

export interface Cow {
  id: string;
  /** Fresh by the old day-283 rule; the real calving is still to be recorded. */
  calvingAssumed?: boolean;
  /** Either identifier may be absent — but never both. Use `label` to show her. */
  earTag?: string;
  name?: string;
  /** Her ID in the farm's herd software (DairyComp), from the import or the
   *  Add Cow form. Tags can repeat; this does not. */
  herdId?: string;
  /** "Bluebell (CA 124 578 1042)", or just the tag when she has no name. */
  label: string;
  farmId: string;
  status: CowStatus;
  inHeat?: boolean;
  breed: string;
  dateOfBirth: string;
  lactationNumber: number;
  currentProgram: string;
  currentLocation: string;
  notes?: string;
  healthStatus?: HealthStatus;
  recheckDueDate?: string;
  lastCalvingDate?: string;
  lastInseminationDate?: string;
  lastInseminationId?: string;
  bullUsed?: string;
  dueDate?: string;
  dryDate?: string;
  cullDate?: string;
  cullReason?: string;
  daysInMilk: number;
  daysOpen: number;
  /** Derived server-side: in milk from calving until dry-off. */
  isMilking?: boolean;
  /** Parentage (Josh, Oct 2): her sire, and her dam's sire. */
  sire?: string;
  maternalSire?: string;
  /** Marked Do Not Breed: off Today's Breed Report and every breeding job.
   *  Her status is DNB from the point she would otherwise be Open. */
  doNotBreed?: boolean;
  /** The protocol she is on now, for the schedule on her page. */
  activeProtocol?: ActiveProtocol;
  history: {
    inseminations: HistoryEvent[];
    pregnancyChecks: HistoryEvent[];
    infections: HistoryEvent[];
    vaccinations: HistoryEvent[];
    treatments: HistoryEvent[];
    calvings: HistoryEvent[];
  };
}

export interface ProtocolStepRecord {
  id: string;
  day: number;
  date: string; // ISO
  treatment: string;
  done: boolean;
  doneOn?: string;
  /** The farm gives this one, not the technician. */
  byFarm: boolean;
}

export interface ActiveProtocol {
  protocol: string;
  /** Oldest first. */
  steps: ProtocolStepRecord[];
}

export interface Farm {
  id: string;
  name: string;
  owner: string;
  address: string;
  city: string;
  province: string;
  postalCode?: string;
  phone: string;
  email: string;
  /** Cows tracked in the system (computed) — the number KPIs use */
  herdSize: number;
  /** Owner-reported total herd size, when it differs from tracked cows */
  reportedHerdSize?: number;
  assignedTechnician: string;
  /** FK for editing; `assignedTechnician` above is the resolved display name. */
  assignedTechnicianId?: string;
  assignedTechnicianPhone?: string;
  assignedTechnicianEmail?: string;
  /** Weekdays this farm is visited, Mon=0 … Sun=6 (5-day = Mon–Fri). */
  visitWeekdays: number[];
  /** This farm gives the last protocol hormone itself, the day before AI. */
  selfInjectNeedling?: boolean;
  /** …and the post-calving 2cc vaccine. */
  selfVaccinate?: boolean;
  /** Asked when the farm is created (Josh, Dec 1): the app dries her off at
   *  day 223 (true), or the farm records its own dry-off (false). */
  autoDryOff?: boolean;
  /** The app makes her Fresh at day 283 (true), or the farm records its own
   *  calvings (false). */
  autoCalving?: boolean;
  /** The post-calving window: no breeding until this many days after
   *  calving. 60 unless the farm changes it (Josh, Dec 11). */
  breedAfterCalvingDays?: number;
  /** Display label for the schedule, e.g. "Mon–Sat". */
  visitScheduleLabel?: string;
  vetId: string;
  upcomingActivities: { id: string; icon: string; label: string; date: string }[];
  notes: string[];
}

export interface Vet {
  id: string;
  name: string;
  clinic: string;
  phone: string;
  email: string;
  farmIds: string[];
  notes: string;
  upcomingVisits: number;
  pendingCases: number;
}

/**
 * The technician's work list, exactly as the server computed it.
 *
 * Report membership rules live in the backend (app/services/report_catalog.py)
 * and nowhere else. The client renders this — it derives no "which cows are on
 * the Heat Report" logic of its own, because two copies of that rule drift and
 * a drifted rule makes a cow silently vanish from someone's day.
 */

/** Which inline form records this row's outcome; null = read-only for this user. */
export type RecordKind =
  | 'heat'
  | 'prostaglandin'
  | 'preg'
  | 'needling'
  | 'insemination'
  | 'vaccination'
  | 'calving'
  | 'enroll'
  | 'dry_off'
  // Not a recording at all: the note a technician leaves for a farm that
  // gives its own last injection.
  | 'farmer_note';

export interface WorklistCow {
  cowId: string;
  earTag?: string;
  /** What tells two animals on one tag apart on a report. */
  herdId?: string;
  name?: string;
  label: string;
  farmId: string;
  status: CowStatus;
  /** "Action Required" — the imperative instruction for this cow today. */
  action: string;
  detail: string;
  lactationNumber: number;
  daysInMilk: number | null;
  daysPostAi: number | null;
  /** Carried so a row can open its recording form without refetching the cow. */
  lastInseminationId?: string;
  lastInseminationDate?: string;
  lastCalvingDate?: string;
  healthStatus?: HealthStatus;
  recordKind: RecordKind | null;
  treatment?: string;
  protocol?: string;
  protocolDay?: number;
  needlingRecordId?: string;
  needlingCompleted: boolean;
  overdue: boolean;
  /** Timed Breeding: shots hidden by the overlap rule that were never given. */
  missedShots: number;
  /** Needling: pending injections beyond the one shown. */
  alsoPending: number;
}

export interface WorklistReport {
  type: string;
  title: string;
  icon: string;
  statusKey: string;
  isWorkReport: boolean;
  count: number;
  subtitle: string;
  canRecord: boolean;
  cows: WorklistCow[];
}

/** Why a farm is (or isn't) on this technician's route today. `not_due` farms
 * are in scope but off-rotation — hidden from the route, kept for herd views. */
export type VisitSchedule = 'visit_today' | 'covering' | 'reassigned' | 'skipped' | 'not_due';

export interface WorklistFarm {
  farmId: string;
  farmName: string;
  address?: string;
  city?: string;
  province?: string;
  phone?: string;
  schedule: VisitSchedule;
  /** "Visit Today" / "Reassigned to Relief Tech — Skip" */
  scheduleLabel: string;
  coveringTechnician?: string;
  reassignReason?: string;
  /** Weekdays this farm is visited, Mon=0 … Sun=6. */
  visitWeekdays: number[];
  /** Display label for the schedule, e.g. "Mon–Sat". */
  visitScheduleLabel?: string;
  nextVisitDate?: string;
  totalCows: number;
  reports: WorklistReport[];
}

export interface Worklist {
  date: string;
  farms: WorklistFarm[];
}

export interface Technician {
  name: string;
  role: string;
  employeeId?: string;
  phone: string;
  email: string;
  region: string;
  activeFarms?: number;
}

/** A staff member the admin can assign to a farm. */
export interface StaffUser {
  id: string;
  name: string;
  email: string;
  role: string;
  /** Which farm a Farm Manager belongs to — without it they see nothing. */
  farmId?: string;
  farmName?: string;
  phone?: string;
  employeeId?: string;
  region?: string;
  /** False while a signed-up account is waiting for an admin to approve it. */
  isActive: boolean;
}

/** Admin, Technicians: what the admin enters for a technician. */
export interface TechnicianInput {
  name: string;
  email: string;
  phone?: string;
  employeeId?: string;
  region?: string;
  /** Add only: the first password, which the admin gives to the technician. */
  password?: string;
}

/** A day-level override of who visits a farm (relief technician cover). */
export interface VisitAssignment {
  farmId: string;
  visitDate: string;              // YYYY-MM-DD
  assignedTechnicianId?: string;  // undefined = visit explicitly skipped
  assignedTechnicianName?: string;
  reason?: string;
}

/** A bull on a farm's semen list (the spec's "Bull Selection"). */
export interface Bull {
  id: string;
  farmId: string;
  name: string;
  code?: string;
  semenType?: 'sexed' | 'conventional' | 'beef';
  active: boolean;
  notes?: string;
}
