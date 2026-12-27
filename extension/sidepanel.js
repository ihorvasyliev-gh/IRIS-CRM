import {
  autoAddressQuery,
  buildSearchFilter,
  courseDateOf,
  doesFormMatchStudent,
  duplicateQuery,
  ECONOMIC_STATUS,
  EMPLOYMENT_LABELS,
  findIrisBatch,
  findIrisDuplicates,
  findIrisRegistrations,
  fillIrisForm,
  formatDate,
  interventionFields,
  irisFormInfo,
  isStrongMatch,
  isLinkableMatch,
  isoDate,
  localDateParts,
  matchesSearch,
  monthName,
  monthStart,
  openIrisIntervention,
  openIrisInterventionForRecord,
  openIrisNewForm,
  openIrisRecord,
  outcomeFields,
  outcomeNote,
  outcomeOptionFields,
  parseTypedDate,
  sameOutcome,
  readIrisLookupOptions,
  safeIrisUrl,
  sortEnrollments,
  toIrisFields,
  toIrishLocalPhone,
  typeAutoAddress,
} from './lib.js';
import {
  DEFAULT_OCCUPATION_OPTIONS,
  guessContract,
  matchOption,
  occupationKey,
  suggestOccupations,
} from './occupations.js';

const $ = (id) => document.getElementById(id);
const COLUMNS = 'id, first_name, last_name, email, phone, address, eircode, dob, iris_id, iris_url, created_at';
const LEGACY_COLUMNS = 'id, first_name, last_name, email, phone, address, eircode, dob, created_at';
const OUTCOME_COLUMNS = 'is_working, started_month, field_of_work, employment_type, last_responded_at';
const ENROLLMENT_COLUMNS = 'id, course_id, status, course_variant, invited_date, confirmed_date, completed_date, created_at';
/** The most rows Supabase returns for one request. */
const MAX_ROWS = 1000;
const FIELD_NAMES = {
  first_name: 'First Name',
  last_name: 'Last Name',
  mobile: 'Mobile No.',
  email: 'Email',
  eircode: 'Eircode',
  dob: 'Date of Birth',
  registration: 'Date of Registration Meeting',
  cab: 'CAB/Lot',
  action: 'Action',
  staff: 'LDC Staff Member',
  intervention_type: 'Intervention Type',
  intervention_date: 'Date of Intervention',
  support_type: 'Support Type',
  case_notes: 'Case Notes',
  personal_plan: 'Personal Plan Agreed',
  status_change: 'Change of status or progression',
  economic_status: 'Current Economic Status',
  employment_start: 'Employment Start Date',
  occupation: 'Occupational group',
  contract: 'Contract Type',
};

const ENROLLMENT_STATUS_LABEL = {
  completed: 'Completed',
  confirmed: 'Confirmed',
  invited: 'Invited',
  requested: 'Requested',
  withdrawn: 'Withdrawn',
  rejected: 'Rejected',
};

const ENROLLMENT_STATUS_TONE = {
  completed: 'ok',
  confirmed: 'accent',
  invited: 'warn',
  requested: 'muted',
  withdrawn: 'muted',
  rejected: 'muted',
};

// ---------- App State ----------
let client = null;
let channel = null;
let outcomeChannel = null;
let enrollmentChannel = null;
let irisColumnsSupported = true;
const irisSyncInFlight = new Set();
let bulkSyncRunning = false;
let bulkSyncCancel = false;

// List & Queue state
let listMode = 'all'; // 'all' | 'working' | 'courses'
let workingFilter = 'pending'; // 'pending' | 'done' | 'all'
let courses = [];
let coursesLoaded = false;
let selectedCourseId = '';
let courseStatus = 'completed'; // 'completed' | 'confirmed' | 'all'
let courseSession = ''; // '' or 'YYYY-MM-DD'

let students = []; // Currently displayed queue
let allHasMore = false;
let workingAll = []; // Full working list (unfiltered by workingFilter/search)
let cohortEnrollments = new Map(); // studentId -> matching enrollment in active course queue

// Selection & Person Workspace state
let activeView = 'list'; // 'list' | 'person'
let selectedId = null;
let currentStudent = null; // Cached so ticking or filtering never ejects the user mid-task
let activeTab = 'individual'; // 'individual' | 'interventions' | 'outcome'
let tabLockedByUser = false;
let focusIndex = -1;

// Per-student cached CRM & IRIS data
const firstRegistered = new Map(); // studentId -> ISO string | null | undefined
const studentEnrollments = new Map(); // studentId -> enrollment[] | undefined
const outcomes = new Map(); // studentId -> row | null | undefined
const dupChecks = new Map(); // studentId -> { state, matches, error, confirmed, stopped }
const registrationsFound = new Map(); // studentId -> match[]
const progress = new Map(); // studentId -> Set<step>
const registrationConfirmed = new Set();

// Course intervention draft (per selected student)
let selectedEnrollmentId = '';
let coursePicked = false; // a course was preselected (or chosen) for this person
let courseDateDraft = { iso: '', typed: '' };

// Job outcome draft (per selected student)
let draft = null;
let notesEditing = false;

// Learned IRIS metadata & user preferences
let irisLists = { occupation: null, contract: null, economic_status: null };
let occupationMemory = {};
let contractMemory = {};
let outcomeFilled = {};
let staffName = '';
let theme = 'system';
let interventionEntity = '';
let individualEntity = '';
let individualSchema = null;
let registrationSchema = null;

// Active IRIS tab state ('' forces initial renderFormInfo even when IRIS is not open)
let formInfo = { kind: '' };
let pendingInfo = null;

// Async/UI helpers
let searchSeq = 0;
let searchTimer = null;
let lastSearchAt = 0;
let staffTimer = null;
let toastTimer = null;
let actionBusy = false;
let busyButton = null;
let lastDuplicatesSig = '';

const studentColumns = () => (irisColumnsSupported ? COLUMNS : LEGACY_COLUMNS);

function isMissingIrisColumnError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '');
  if (code !== '42703' && code !== 'PGRST204' && !/column|schema cache/i.test(msg)) return false;
  return /iris_id|iris_url/i.test(msg);
}

// Whether a realtime change is about the person on screen (a deleted row comes without its student).
function concernsSelected(change) {
  const id = (change.new && change.new.student_id) || (change.old && change.old.student_id);
  return Boolean(selectedId) && (!id || id === selectedId);
}

// ---------- Screen & Theme Helpers ----------
function showScreen(section) {
  for (const id of ['setup', 'login', 'main']) $(id).hidden = id !== section;
  const inMain = section === 'main';
  $('refresh-iris').hidden = !inMain;
  $('open-settings').hidden = !inMain;
  $('logout').hidden = !inMain;
}

function applyTheme(choice) {
  theme = ['system', 'light', 'dark'].includes(choice) ? choice : 'system';
  document.body.dataset.theme = theme;
  for (const btn of $('theme-picker').querySelectorAll('button')) {
    btn.setAttribute('aria-checked', String(btn.dataset.themeChoice === theme));
  }
}

function showToast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 1900);
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function initials(s) {
  const letters = [s.first_name, s.last_name].map((n) => String(n || '').trim().charAt(0)).join('');
  return letters.toUpperCase() || '?';
}

function fullName(s) {
  return `${s.first_name || ''} ${s.last_name || ''}`.trim() || '(no name)';
}

function typedDate(iso) {
  return { iso: iso || '', typed: formatDate(iso) };
}

function readDateInput(input) {
  const raw = input.value;
  const iso = parseTypedDate(raw);
  return { iso, typed: raw };
}

const filledOn = (id) => formatDate(isoDate(localDateParts(outcomeFilled[id])));
const answeredOn = (outcome) => formatDate(isoDate(localDateParts(outcome && outcome.last_responded_at)));

function isIrisUrl(url) {
  try {
    return new URL(url).hostname.endsWith('.dynamics.com');
  } catch (e) {
    return false;
  }
}

// ---------- Version & Folder Update Check ----------
$('version').textContent = `v${chrome.runtime.getManifest().version}`;

async function checkForUpdate() {
  try {
    const onDisk = await (await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' })).json();
    if (!onDisk?.version || onDisk.version === chrome.runtime.getManifest().version) return;
    $('update-text').textContent = `Version ${onDisk.version} is ready.`;
    $('update-banner').hidden = false;
  } catch (error) {
    console.error(error);
  }
}
$('update-now').addEventListener('click', () => chrome.runtime.reload());
checkForUpdate();
setInterval(checkForUpdate, 10 * 60 * 1000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkForUpdate();
});

// ---------- Startup & Auth ----------
async function start() {
  const saved = await chrome.storage.local.get([
    'supabaseUrl', 'supabaseKey', 'irisLists', 'occupationMemory', 'contractMemory', 'outcomeFilled',
    'workingOnly', 'listMode', 'workingFilter', 'selectedCourseId', 'courseStatus', 'courseSession',
    'staffName', 'theme', 'interventionEntity', 'individualEntity', 'individualSchema', 'registrationSchema',
  ]);
  individualSchema = saved.individualSchema || null;
  registrationSchema = saved.registrationSchema || null;
  interventionEntity = saved.interventionEntity || '';
  individualEntity = saved.individualEntity || '';
  irisLists = { occupation: null, contract: null, economic_status: null, ...(saved.irisLists || {}) };
  occupationMemory = saved.occupationMemory || {};
  contractMemory = saved.contractMemory || {};
  outcomeFilled = saved.outcomeFilled || {};
  staffName = saved.staffName || '';
  listMode = saved.listMode || (saved.workingOnly ? 'working' : 'all');
  workingFilter = saved.workingFilter || 'pending';
  selectedCourseId = saved.selectedCourseId || '';
  courseStatus = saved.courseStatus || 'completed';
  courseSession = saved.courseSession || '';

  applyTheme(saved.theme || 'system');
  $('set-staff').value = staffName;
  syncModeUI();
  updateMemorySummary();

  const preset = self.CRM_CONFIG || {};
  const baked = Boolean(preset.supabaseUrl && preset.supabaseKey);
  const supabaseUrl = baked ? preset.supabaseUrl.trim().replace(/\/+$/, '') : saved.supabaseUrl;
  const supabaseKey = baked ? preset.supabaseKey.trim() : saved.supabaseKey;
  $('reset-setup').hidden = baked;
  if (!supabaseUrl || !supabaseKey) return showScreen('setup');

  client = supabase.createClient(supabaseUrl, supabaseKey);
  client.auth.onAuthStateChange((_event, session) => {
    if (session) enterMain();
    else leaveMain();
  });
  const { data } = await client.auth.getSession();
  if (!data.session) showScreen('login');
}

function enterMain() {
  if (!$('main').hidden) return;
  showScreen('main');
  setView('list');
  $('search').focus();
  refreshWorkingBadge();
  runSearch();
  refreshFormInfo(true);

  channel = client
    .channel('iris-students')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'students' }, () => scheduleSearch())
    .subscribe();
  outcomeChannel = client
    .channel('iris-outcomes')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'employment_status' }, (change) => {
      refreshWorkingBadge();
      if (listMode === 'working') scheduleSearch();
      if (concernsSelected(change)) loadOutcome(selectedId);
    })
    .subscribe();
  enrollmentChannel = client
    .channel('iris-enrollments')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'enrollments' }, (change) => {
      if (listMode === 'courses') scheduleSearch();
      if (concernsSelected(change)) loadStudentEnrollments(selectedId);
    })
    .subscribe();
}

function leaveMain() {
  bulkSyncCancel = true;
  irisSyncInFlight.clear();
  if (channel) client.removeChannel(channel);
  if (outcomeChannel) client.removeChannel(outcomeChannel);
  if (enrollmentChannel) client.removeChannel(enrollmentChannel);
  channel = null;
  outcomeChannel = null;
  enrollmentChannel = null;
  students = [];
  workingAll = [];
  courses = [];
  coursesLoaded = false;
  selectedId = null;
  currentStudent = null;
  draft = null;
  outcomes.clear();
  firstRegistered.clear();
  studentEnrollments.clear();
  dupChecks.clear();
  registrationsFound.clear();
  showScreen('login');
}

$('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  await chrome.storage.local.set({
    supabaseUrl: String(form.get('url')).trim().replace(/\/+$/, ''),
    supabaseKey: String(form.get('key')).trim(),
  });
  start();
});

$('reset-setup').addEventListener('click', async () => {
  await chrome.storage.local.remove(['supabaseUrl', 'supabaseKey']);
  location.reload();
});

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  const button = e.target.querySelector('button[type="submit"]');
  button.disabled = true;
  $('login-error').hidden = true;
  const { error } = await client.auth.signInWithPassword({
    email: String(form.get('email')).trim(),
    password: String(form.get('password')),
  });
  button.disabled = false;
  if (error) {
    $('login-error').textContent = error.message;
    $('login-error').hidden = false;
  }
});

$('logout').addEventListener('click', () => client.auth.signOut());

// ---------- Settings Panel ----------
function toggleSettings(forceOpen) {
  const panel = $('settings');
  const open = typeof forceOpen === 'boolean' ? forceOpen : panel.hidden;
  panel.hidden = !open;
  $('open-settings').setAttribute('aria-expanded', String(open));
  if (open) {
    updateMemorySummary();
    $('set-staff').focus();
  }
}

$('open-settings').addEventListener('click', () => toggleSettings());
$('close-settings').addEventListener('click', () => toggleSettings(false));

function saveStaffName() {
  staffName = $('set-staff').value.trim();
  chrome.storage.local.set({ staffName });
  $('staff-saved').hidden = false;
  setTimeout(() => { $('staff-saved').hidden = true; }, 1400);
}
$('set-staff').addEventListener('input', () => {
  clearTimeout(staffTimer);
  staffTimer = setTimeout(saveStaffName, 400);
});
$('set-staff').addEventListener('change', () => {
  clearTimeout(staffTimer);
  $('set-staff').value = $('set-staff').value.trim();
  saveStaffName();
});

$('theme-picker').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-theme-choice]');
  if (!btn) return;
  applyTheme(btn.dataset.themeChoice);
  chrome.storage.local.set({ theme });
});

function updateMemorySummary() {
  const occCount = Object.keys(occupationMemory).length;
  const tickCount = Object.keys(outcomeFilled).length;
  $('memory-summary').textContent = `${occCount} occupation ${occCount === 1 ? 'mapping' : 'mappings'} remembered · ${tickCount} ${tickCount === 1 ? 'outcome' : 'outcomes'} ticked as entered.`;
  const diag = $('iris-diag');
  if (diag) {
    const indStatus = individualSchema && individualSchema.entity
      ? `Individual fields learned (${individualSchema.entity})`
      : 'Individual fields not learned yet — open any Individual in IRIS once';
    const regStatus = registrationSchema ? ' · Registration check ready' : '';
    diag.textContent = `IRIS: ${indStatus}${regStatus}.`;
  }
}

function wireTwoStepReset(button, defaultText, confirmText, onConfirm) {
  let armed = false;
  let timer = null;
  const disarm = () => {
    armed = false;
    clearTimeout(timer);
    button.textContent = defaultText;
    button.classList.remove('danger-confirm');
  };
  button.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      button.textContent = confirmText;
      button.classList.add('danger-confirm');
      timer = setTimeout(disarm, 4000);
      return;
    }
    disarm();
    onConfirm();
  });
}

wireTwoStepReset($('clear-occ-memory'), 'Clear occupations', 'Click again to clear', () => {
  occupationMemory = {};
  contractMemory = {};
  chrome.storage.local.set({ occupationMemory, contractMemory });
  updateMemorySummary();
  if (draft) {
    draft.occupationChosen = false;
    draft.contractChosen = false;
    suggestInto(draft);
    renderOutcome();
  }
  showToast('Occupation memory cleared');
});

wireTwoStepReset($('clear-outcome-ticks'), 'Clear outcome ticks', 'Click again to clear', () => {
  outcomeFilled = {};
  chrome.storage.local.set({ outcomeFilled });
  updateMemorySummary();
  refreshWorkingBadge();
  if (listMode === 'working') runSearch();
  if (currentStudent) renderOutcome();
  showToast('Outcome ticks cleared');
});

// ---------- Manual CRM & IRIS Refresh ----------
$('refresh-iris').addEventListener('click', async () => {
  const btn = $('refresh-iris');
  btn.classList.add('spinning');
  try {
    const jobs = [refreshFormInfo(true), refreshWorkingBadge(), runSearch()];
    if (selectedId) {
      dupChecks.delete(selectedId);
      registrationsFound.delete(selectedId);
      lastDuplicatesSig = '';
      jobs.push(loadStudentEnrollments(selectedId), loadOutcome(selectedId));
    }
    await Promise.all(jobs);
    if (selectedId) await checkDuplicates(selectedId);
    if (draft) await refreshIrisLists();
    updateMemorySummary();
    showToast('CRM & IRIS refreshed');
  } finally {
    btn.classList.remove('spinning');
  }
});

// ---------- View Switching (Master-Detail) ----------
function setView(view) {
  activeView = view;
  $('view-list').hidden = view !== 'list';
  $('view-person').hidden = view !== 'person';
  if (view === 'person') {
    updateQueueNav();
    const scroll = document.querySelector('.person-scroll');
    if (scroll) scroll.scrollTop = 0;
  } else {
    renderResults();
  }
}

$('back-to-list').addEventListener('click', () => setView('list'));

$('quick-search').addEventListener('click', () => {
  setView('list');
  const input = $('search');
  input.focus();
  input.select();
});

function updateQueueNav() {
  const backText = listMode === 'working'
    ? 'Working'
    : listMode === 'courses'
      ? ((courses.find((c) => c.id === selectedCourseId) || {}).name || 'Courses')
      : 'All people';
  $('back-label').textContent = backText;

  const idx = students.findIndex((s) => s.id === selectedId);
  const total = students.length;
  const stepper = $('queue-stepper');
  if (total <= 1 && idx < 0) {
    stepper.hidden = true;
    return;
  }
  stepper.hidden = false;
  $('queue-pos').textContent = idx >= 0 ? `${idx + 1} / ${total}` : `– / ${total}`;
  $('prev-person').disabled = idx <= 0;
  $('next-person').disabled = idx < 0 ? total === 0 : idx >= total - 1;
}

function stepQueue(delta) {
  if (!students.length) return;
  const idx = students.findIndex((s) => s.id === selectedId);
  const nextIdx = idx < 0 ? 0 : idx + delta;
  if (nextIdx < 0 || nextIdx >= students.length) return;
  select(students[nextIdx].id);
}

$('prev-person').addEventListener('click', () => stepQueue(-1));
$('next-person').addEventListener('click', () => stepQueue(1));

// ---------- List Modes, Filters & Search ----------
function syncModeUI() {
  for (const btn of $('mode-tabs').querySelectorAll('button')) {
    btn.setAttribute('aria-selected', String(btn.dataset.mode === listMode));
  }
  $('working-bar').hidden = listMode !== 'working';
  $('courses-bar').hidden = listMode !== 'courses';
  for (const pill of $('working-filters').querySelectorAll('button')) {
    pill.classList.toggle('active', pill.dataset.wfilter === workingFilter);
  }
  for (const pill of $('course-status-filters').querySelectorAll('button')) {
    pill.classList.toggle('active', pill.dataset.cstatus === courseStatus);
  }
}

$('mode-tabs').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-mode]');
  if (!btn || btn.dataset.mode === listMode) return;
  listMode = btn.dataset.mode;
  chrome.storage.local.set({ listMode, workingOnly: listMode === 'working' });
  syncModeUI();
  if (listMode === 'courses' && !coursesLoaded) await loadCoursesList();
  runSearch();
});

$('working-filters').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-wfilter]');
  if (!btn || btn.dataset.wfilter === workingFilter) return;
  workingFilter = btn.dataset.wfilter;
  chrome.storage.local.set({ workingFilter });
  syncModeUI();
  applyWorkingFilterAndRender();
});

$('course-select').addEventListener('change', (e) => {
  selectedCourseId = e.target.value;
  courseSession = '';
  chrome.storage.local.set({ selectedCourseId, courseSession });
  runSearch();
});

$('course-status-filters').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-cstatus]');
  if (!btn || btn.dataset.cstatus === courseStatus) return;
  courseStatus = btn.dataset.cstatus;
  courseSession = '';
  chrome.storage.local.set({ courseStatus, courseSession });
  syncModeUI();
  runSearch();
});

$('course-session').addEventListener('change', (e) => {
  courseSession = e.target.value;
  chrome.storage.local.set({ courseSession });
  runSearch();
});

function syncSearchDecor() {
  const hasText = Boolean($('search').value);
  $('search-clear').hidden = !hasText;
  $('search-kbd').hidden = hasText;
}

$('search').addEventListener('input', () => {
  syncSearchDecor();
  scheduleSearch();
});

$('search-clear').addEventListener('click', () => {
  $('search').value = '';
  syncSearchDecor();
  $('search').focus();
  runSearch();
});

function scheduleSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 200);
}

// Filled into an IRIS form from this browser, and the person has not answered again since.
function isFilled(id) {
  const at = Date.parse(outcomeFilled[id] || '');
  if (Number.isNaN(at)) return false;
  const outcome = outcomes.get(id);
  const answered = Date.parse((outcome && outcome.last_responded_at) || '');
  return Number.isNaN(answered) || at >= answered;
}

async function refreshWorkingBadge() {
  if (!client) return;
  try {
    const { data, error } = await client
      .from('employment_status')
      .select('student_id, last_responded_at')
      .eq('is_working', true)
      .limit(MAX_ROWS);
    if (error || !data) return;
    let pending = 0;
    for (const row of data) {
      const at = Date.parse(outcomeFilled[row.student_id] || '');
      const answered = Date.parse(row.last_responded_at || '');
      const done = !Number.isNaN(at) && (Number.isNaN(answered) || at >= answered);
      if (!done) pending++;
    }
    const badge = $('working-badge');
    badge.textContent = String(pending);
    badge.hidden = pending === 0;
  } catch (e) {
    // Non-critical background badge refresh.
  }
}

async function loadCoursesList() {
  if (!client) return;
  let res = await client.from('courses').select('id, name, archived_at').is('archived_at', null).order('name');
  if (res.error) {
    // Fallback if older DB lacks archived_at.
    res = await client.from('courses').select('id, name').order('name');
  }
  if (res.error) {
    // Keeps coursesLoaded false: the next search tries again
    $('course-select').replaceChildren(makeOption('', 'Could not load courses'));
    return;
  }
  coursesLoaded = true;
  courses = res.data || [];
  const select = $('course-select');
  if (!courses.length) {
    select.replaceChildren(makeOption('', 'No active courses'));
    selectedCourseId = '';
    return;
  }
  if (!courses.some((c) => c.id === selectedCourseId)) {
    selectedCourseId = courses[0].id;
    chrome.storage.local.set({ selectedCourseId });
  }
  select.replaceChildren(...courses.map((c) => makeOption(c.id, c.name)));
  select.value = selectedCourseId;
}

function makeOption(value, text) {
  const el = document.createElement('option');
  el.value = value;
  el.textContent = text;
  return el;
}

async function runSearch() {
  if (!client) return;
  const seq = ++searchSeq;
  lastSearchAt = Date.now();
  const query = $('search').value;
  $('search-spin').hidden = false;
  try {
    if (listMode === 'working') {
      const found = await fetchWorking();
      if (seq !== searchSeq) return;
      if (found.error) return showSearchError(found.error.message);
      workingAll = found.students;
      applyWorkingFilterAndRender();
      return;
    }
    if (listMode === 'courses') {
      if (!coursesLoaded) await loadCoursesList();
      if (seq !== searchSeq) return;
      const found = await fetchCourseRoster(query);
      if (seq !== searchSeq) return;
      if (found.error) return showSearchError(found.error.message);
      students = found.students;
      allHasMore = false;
      cohortEnrollments = found.byStudent;
      $('search-state').textContent = found.note;
      syncFocusAfterSearch(query);
      renderResults();
      return;
    }
    const found = await fetchAllStudents(query);
    if (seq !== searchSeq) return;
    if (found.error) return showSearchError(found.error.message);
    students = found.students;
    allHasMore = found.hasMore;
    $('search-state').textContent = found.note;
    syncFocusAfterSearch(query);
    renderResults();
  } finally {
    if (seq === searchSeq) $('search-spin').hidden = true;
  }
}

function showSearchError(message) {
  $('search-state').textContent = `CRM error: ${message}`;
}

function syncFocusAfterSearch(query) {
  focusIndex = students.findIndex((x) => x.id === selectedId);
  if (focusIndex >= 0 && currentStudent && students[focusIndex].id === currentStudent.id) {
    currentStudent = students[focusIndex];
    if (activeView === 'person') renderPersonCard(currentStudent);
  }
  if (focusIndex < 0 && query.trim() && students.length) focusIndex = 0;
  if (activeView === 'person') updateQueueNav();
}

async function fetchAllStudents(query) {
  const run = () => {
    let request = client.from('students').select(studentColumns());
    const filter = buildSearchFilter(query, { includeIrisId: irisColumnsSupported });
    if (filter) request = request.or(filter);
    return request.order('created_at', { ascending: false }).limit(31);
  };
  let { data, error } = await run();
  if (error && irisColumnsSupported && isMissingIrisColumnError(error)) {
    irisColumnsSupported = false;
    ({ data, error } = await run());
  }
  if (error) return { error };
  const rows = data || [];
  const hasMore = rows.length > 30;
  const list = hasMore ? rows.slice(0, 30) : rows;
  const note = list.length
    ? (query.trim() ? `${list.length}${hasMore ? '+' : ''} matching` : 'Newest students')
    : '';
  return { students: list, hasMore, note };
}

async function fetchWorking() {
  const run = () => client
    .from('employment_status')
    .select(`${OUTCOME_COLUMNS}, students(${studentColumns()})`)
    .eq('is_working', true)
    .order('last_responded_at', { ascending: false, nullsFirst: false })
    .limit(MAX_ROWS);
  let { data, error } = await run();
  if (error && irisColumnsSupported && isMissingIrisColumnError(error)) {
    irisColumnsSupported = false;
    ({ data, error } = await run());
  }
  if (error) return { error };
  const list = [];
  for (const { students: person, ...outcome } of data || []) {
    const student = Array.isArray(person) ? person[0] : person;
    if (!student) continue;
    outcomes.set(student.id, outcome);
    list.push(student);
  }
  return { students: list };
}

function applyWorkingFilterAndRender() {
  const query = $('search').value;
  const matched = workingAll.filter((s) => matchesSearch(s, query));
  const pendingList = matched.filter((s) => !isFilled(s.id));
  const doneList = matched.filter((s) => isFilled(s.id));

  // Overall progress bar uses full workingAll counts
  const totalAll = workingAll.length;
  const doneAll = workingAll.filter((s) => isFilled(s.id)).length;
  const pendingAll = totalAll - doneAll;
  const pct = totalAll ? Math.round((doneAll / totalAll) * 100) : 0;
  $('working-progress-text').textContent = totalAll
    ? `${doneAll} of ${totalAll} entered in IRIS (${pct}%)`
    : 'No working outcomes in CRM yet';
  $('working-progress-fill').style.width = `${pct}%`;

  const badge = $('working-badge');
  badge.textContent = String(pendingAll);
  badge.hidden = pendingAll === 0;

  $('wf-pending').textContent = String(pendingList.length);
  $('wf-done').textContent = String(doneList.length);
  $('wf-all').textContent = String(matched.length);

  if (workingFilter === 'pending') students = pendingList;
  else if (workingFilter === 'done') students = doneList;
  else students = [...pendingList, ...doneList];

  allHasMore = false;
  $('search-state').textContent = query.trim() && students.length ? `${students.length} matching` : '';
  syncFocusAfterSearch(query);
  renderResults();
  if (currentStudent && activeView === 'person') renderOutcomeDoneBar();
}

async function fetchCourseRoster(query) {
  if (!selectedCourseId) return { students: [], byStudent: new Map(), note: '' };
  // The status is filtered by the database: a busy course has more enrollments than one answer holds
  const run = () => {
    const request = client
      .from('enrollments')
      .select(`${ENROLLMENT_COLUMNS}, students(${studentColumns()})`)
      .eq('course_id', selectedCourseId);
    return (courseStatus === 'all' ? request : request.eq('status', courseStatus))
      .order('created_at', { ascending: false })
      .limit(MAX_ROWS);
  };
  let { data, error } = await run();
  if (error && irisColumnsSupported && isMissingIrisColumnError(error)) {
    irisColumnsSupported = false;
    ({ data, error } = await run());
  }
  if (error) return { error };

  const statusFiltered = (data || []).filter((row) => (Array.isArray(row.students) ? row.students[0] : row.students));

  // Collect distinct session dates for this course + status
  const dates = [...new Set(statusFiltered.map((row) => courseDateOf(row)).filter(Boolean))]
    .sort((a, b) => b.localeCompare(a));
  const sessionSelect = $('course-session');
  if (dates.length) {
    sessionSelect.hidden = false;
    if (courseSession && !dates.includes(courseSession)) courseSession = '';
    sessionSelect.replaceChildren(
      makeOption('', `All dates (${dates.length})`),
      ...dates.map((d) => makeOption(d, formatDate(d))),
    );
    sessionSelect.value = courseSession;
  } else {
    sessionSelect.hidden = true;
    courseSession = '';
  }

  const byStudent = new Map();
  const list = [];
  const ranked = sortEnrollments(statusFiltered);
  for (const row of ranked) {
    if (courseSession && courseDateOf(row) !== courseSession) continue;
    const student = Array.isArray(row.students) ? row.students[0] : row.students;
    if (!student || !matchesSearch(student, query)) continue;
    if (byStudent.has(student.id)) continue;
    byStudent.set(student.id, { ...row, course_name: (courses.find((c) => c.id === selectedCourseId) || {}).name || '' });
    list.push(student);
  }
  const note = list.length ? `${list.length} ${list.length === 1 ? 'participant' : 'participants'}${(data || []).length === MAX_ROWS ? ` (newest ${MAX_ROWS} enrollments only)` : ''}` : '';
  return { students: list, byStudent, note };
}

function renderResults() {
  const list = $('results');
  const empty = $('list-empty');
  const footer = $('list-footer');

  list.replaceChildren(
    ...students.map((s, i) => {
      const li = document.createElement('li');
      const outcome = listMode === 'working' ? outcomes.get(s.id) : null;
      const done = Boolean(outcome) && isFilled(s.id);
      const cohort = listMode === 'courses' ? cohortEnrollments.get(s.id) : null;

      li.className = [
        s.id === selectedId ? 'active' : '',
        done ? 'done' : '',
        i === focusIndex ? 'focus' : '',
      ].filter(Boolean).join(' ');
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(s.id === selectedId));

      const avatar = document.createElement('span');
      avatar.className = 'avatar';
      avatar.textContent = done ? '✓' : initials(s);

      const who = document.createElement('div');
      who.className = 'who';

      const rowTop = document.createElement('div');
      rowTop.className = 'row-top';
      const nameEl = document.createElement('div');
      nameEl.className = 'name';
      nameEl.textContent = fullName(s);
      rowTop.append(nameEl);

      // Right-hand contextual status pills
      const pills = [];
      if (s.iris_id) {
        const irisTag = document.createElement('span');
        irisTag.className = listMode === 'all' ? 'row-pill ok iris-pill' : 'row-pill ok';
        irisTag.textContent = listMode === 'all' ? `✓ ${s.iris_id}` : '✓ IRIS';
        irisTag.title = `In IRIS: ${s.iris_id}`;
        pills.push(irisTag);
      }
      if (listMode === 'working' && outcome) {
        const pill = document.createElement('span');
        if (done) {
          pill.className = 'row-pill ok';
          pill.textContent = `Entered ${filledOn(s.id)}`;
        } else if (outcome.employment_type && EMPLOYMENT_LABELS[outcome.employment_type]) {
          pill.className = 'row-pill accent';
          pill.textContent = EMPLOYMENT_LABELS[outcome.employment_type];
        }
        if (pill.textContent) pills.push(pill);
      } else if (listMode === 'courses' && cohort) {
        const pill = document.createElement('span');
        pill.className = `row-pill ${ENROLLMENT_STATUS_TONE[cohort.status] || 'muted'}`;
        pill.textContent = ENROLLMENT_STATUS_LABEL[cohort.status] || cohort.status;
        pills.push(pill);
      }
      if (pills.length === 1) {
        rowTop.append(pills[0]);
      } else if (pills.length > 1) {
        const wrap = document.createElement('span');
        wrap.className = 'row-pills';
        wrap.append(...pills);
        rowTop.append(wrap);
      }

      const sub = document.createElement('div');
      sub.className = 'sub';
      if (listMode === 'working' && outcome) {
        const since = monthName(monthStart(outcome.started_month)).replace(/^([A-Za-z]{3})[a-z]+/, '$1');
        sub.textContent = [
          outcome.field_of_work ? `“${outcome.field_of_work.trim()}”` : 'No workplace noted',
          since || (outcome.last_responded_at ? answeredOn(outcome) : ''),
        ].filter(Boolean).join(' · ');
      } else if (listMode === 'courses' && cohort) {
        const d = courseDateOf(cohort);
        sub.textContent = [
          d ? formatDate(d) : '',
          cohort.course_variant || '',
          toIrishLocalPhone(s.phone) || s.email,
        ].filter(Boolean).join(' · ');
      } else {
        const contact = [toIrishLocalPhone(s.phone), s.email].filter(Boolean);
        if (contact.length < 2 && s.dob) contact.push(formatDate(s.dob));
        if (contact.length < 2 && s.eircode) contact.push(s.eircode.trim().toUpperCase());
        sub.textContent = contact.join(' · ');
      }

      who.append(rowTop, sub);
      li.append(avatar, who);
      li.addEventListener('click', () => select(s.id));
      return li;
    }),
  );

  // Empty state
  if (!students.length) {
    empty.hidden = false;
    const query = $('search').value.trim();
    const p = document.createElement('p');
    const nodes = [p];
    if (query) {
      p.textContent = `Nobody matches “${query}”.`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini-btn';
      btn.textContent = 'Clear search';
      btn.addEventListener('click', () => $('search-clear').click());
      nodes.push(btn);
    } else if (listMode === 'working' && workingFilter === 'pending' && workingAll.length > 0) {
      p.textContent = 'All working outcomes have been entered in IRIS!';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini-btn';
      btn.textContent = 'Show entered';
      btn.addEventListener('click', () => {
        workingFilter = 'done';
        chrome.storage.local.set({ workingFilter });
        syncModeUI();
        applyWorkingFilterAndRender();
      });
      nodes.push(btn);
    } else if (listMode === 'working') {
      p.textContent = workingFilter === 'done'
        ? 'No outcomes have been ticked as entered in this browser yet.'
        : 'Nobody has answered that they are working yet.';
    } else if (listMode === 'courses') {
      p.textContent = courseStatus !== 'all'
        ? `No ${courseStatus} participants in this course${courseSession ? ` on ${formatDate(courseSession)}` : ''}.`
        : 'No participants found for this course.';
      if (courseStatus !== 'all' || courseSession) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mini-btn';
        btn.textContent = 'Show all participants';
        btn.addEventListener('click', () => {
          courseStatus = 'all';
          courseSession = '';
          chrome.storage.local.set({ courseStatus, courseSession });
          syncModeUI();
          runSearch();
        });
        nodes.push(btn);
      }
    } else {
      p.textContent = 'No students yet. Your CRM role may not allow viewing them.';
    }
    empty.replaceChildren(...nodes);
  } else {
    empty.hidden = true;
  }

  // Truncation hint for All mode
  if (listMode === 'all' && allHasMore) {
    footer.hidden = false;
    footer.textContent = 'Showing first 30 results — type more to narrow down.';
  } else {
    footer.hidden = true;
  }
}

// ---------- Selecting a Person ----------
function select(id) {
  const s = students.find((x) => x.id === id) || workingAll.find((x) => x.id === id) || (currentStudent && currentStudent.id === id ? currentStudent : null);
  if (!s) return;

  selectedId = id;
  currentStudent = s;
  draft = null;
  notesEditing = false;
  tabLockedByUser = false;
  selectedEnrollmentId = '';
  coursePicked = false;
  courseDateDraft = { iso: '', typed: '' };
  $('course-date').value = '';
  $('course-date').classList.remove('bad');
  $('course-date-clear').hidden = true;

  $('fill-report').replaceChildren();
  $('int-report').replaceChildren();
  $('outcome-report').replaceChildren();

  focusIndex = students.findIndex((x) => x.id === id);

  // Fresh IRIS lookup on every pick
  dupChecks.delete(id);
  registrationsFound.delete(id);
  lastDuplicatesSig = '';

  // Choose initial tab smartly
  activeTab = chooseInitialTab(s);
  setView('person');
  renderPersonWorkspace();

  // Kick off async fetches in parallel
  checkDuplicates(id);
  loadStudentEnrollments(id);
  loadOutcome(id);
}

async function loadStudentEnrollments(id) {
  const { data, error } = await client
    .from('enrollments')
    .select(`${ENROLLMENT_COLUMNS}, courses(name)`)
    .eq('student_id', id)
    .order('created_at', { ascending: true });
  const before = studentEnrollments.get(id);
  if (error) {
    // A failed reload keeps what is on screen
    if (!before) {
      firstRegistered.set(id, undefined);
      studentEnrollments.set(id, undefined);
    }
  } else {
    const rows = data || [];
    firstRegistered.set(id, rows[0] ? rows[0].created_at : null);
    const normalized = sortEnrollments(rows.map((r) => ({
      ...r,
      course_name: (Array.isArray(r.courses) ? r.courses[0] : r.courses)?.name || 'Course',
    })));
    studentEnrollments.set(id, normalized);
    if (id === selectedId && !keepCourseChoice(before, normalized)) autoPickCourseForStudent(normalized);
  }
  if (id === selectedId) renderPersonWorkspace();
}

// A reload in the background must not undo the course and date chosen for this person.
function keepCourseChoice(before, list) {
  if (!coursePicked) return false;
  if (!selectedEnrollmentId) return true;
  const now = list.find((e) => e.id === selectedEnrollmentId);
  if (!now) return false;
  const was = (before || []).find((e) => e.id === selectedEnrollmentId);
  // The date follows the CRM until it is typed over
  if (was && courseDateDraft.iso === courseDateOf(was) && courseDateOf(now) !== courseDateOf(was)) pickCourseEnrollment(now);
  return true;
}

function autoPickCourseForStudent(list) {
  if (!list.length) return;
  coursePicked = true;
  // If user came from Courses queue, preselect that exact course enrollment.
  const cohort = listMode === 'courses' ? cohortEnrollments.get(selectedId) : null;
  const preferred = (cohort && list.find((e) => e.id === cohort.id))
    || (listMode === 'courses' && selectedCourseId && list.find((e) => e.course_id === selectedCourseId))
    || list[0];
  if (preferred) pickCourseEnrollment(preferred);
}

function pickCourseEnrollment(enrollment) {
  if (!enrollment) {
    selectedEnrollmentId = '';
    courseDateDraft = { iso: '', typed: '' };
  } else {
    selectedEnrollmentId = enrollment.id;
    const d = courseDateOf(enrollment);
    courseDateDraft = typedDate(d);
  }
  $('course-date').value = courseDateDraft.typed;
  $('course-date').classList.remove('bad');
  $('course-date-clear').hidden = !courseDateDraft.typed;
}

async function loadOutcome(id) {
  const { data, error } = await client
    .from('employment_status')
    .select(OUTCOME_COLUMNS)
    .eq('student_id', id)
    .limit(1);
  // A failed reload keeps the answer already on screen
  outcomes.set(id, error ? outcomes.get(id) : (data[0] || null));
  if (id !== selectedId) return;
  // Choices made for this answer stay; a new answer starts over
  if (draft && !sameOutcome(draft.source, outcomes.get(id))) draft = null;
  maybeRefineInitialTab();
  renderPersonWorkspace();
  if (draft) refreshIrisLists();
}

// ---------- Smart Tab Selection ----------
function personIrisState(id) {
  const check = dupChecks.get(id);
  const strongMatches = check && check.state === 'done' ? check.matches.filter(isStrongMatch) : [];
  const openNow = Boolean(
    formInfo.kind === 'individual' && formInfo.recordId && strongMatches.some((m) => m.id.toLowerCase() === formInfo.recordId),
  );
  const s = (currentStudent && currentStudent.id === id) ? currentStudent : students.find((x) => x.id === id);
  const inIrisCrm = Boolean(s && s.iris_id && String(s.iris_id).trim());
  const inIris = strongMatches.length > 0 || inIrisCrm;
  return { check, strongMatches, inIris, inIrisCrm, openNow };
}

function chooseInitialTab(s) {
  const outcome = outcomes.get(s.id);
  const working = Boolean(outcome && outcome.is_working);
  const { inIris } = personIrisState(s.id);
  if (listMode === 'working') return 'outcome';
  if (formInfo.kind === 'individual' && formInfo.isNew) return 'individual';
  if (formInfo.kind === 'intervention') return working && !isFilled(s.id) ? 'outcome' : 'interventions';
  if (listMode === 'courses' && inIris) return 'interventions';
  if (inIris) {
    const regs = registrationsFound.get(s.id);
    if (working && !isFilled(s.id) && regs && regs.length) return 'outcome';
    return 'interventions';
  }
  return 'individual';
}

function maybeRefineInitialTab() {
  if (tabLockedByUser || !currentStudent) return;
  const nextTab = chooseInitialTab(currentStudent);
  if (nextTab !== activeTab) {
    activeTab = nextTab;
    renderTabs();
  }
}

function switchTab(tab, byUser = true) {
  activeTab = tab;
  if (byUser) tabLockedByUser = true;
  renderTabs();
}

$('action-tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-tab]');
  if (!btn) return;
  switchTab(btn.dataset.tab, true);
});

// ---------- Rendering Person Workspace ----------
function renderPersonWorkspace() {
  const s = currentStudent;
  if (!s) return;
  updateQueueNav();
  renderPersonCard(s);
  renderTabs();
  renderDuplicates();
  renderInterventions(s);
  renderOutcome();
}

function registeredText(id) {
  if (!firstRegistered.has(id)) return '';
  const at = firstRegistered.get(id);
  if (at === undefined) return '';
  const parts = localDateParts(at);
  return parts ? parts.reverse().map((n) => String(n).padStart(2, '0')).join('/') : '';
}

async function copyFact(value, label, button) {
  try {
    await navigator.clipboard.writeText(value);
    if (button) {
      button.classList.add('copied');
      setTimeout(() => button.classList.remove('copied'), 1100);
    }
    showToast(`Copied ${label}`);
  } catch (e) {
    showToast('Could not copy');
  }
}

function makeFactButton(key, value, { wide = false } = {}) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = wide ? 'fact-btn wide-fact' : 'fact-btn';
  btn.title = `Click to copy ${key.toLowerCase()}`;
  const k = document.createElement('span');
  k.className = 'fact-k';
  k.textContent = key;
  const v = document.createElement('span');
  v.className = 'fact-v';
  v.textContent = value;
  btn.append(k, v);
  btn.addEventListener('click', () => copyFact(value, key.toLowerCase(), btn));
  return btn;
}

function renderPersonCard(s) {
  $('sel-avatar').textContent = initials(s);
  $('sel-name').textContent = fullName(s);

  // Status badges next to name
  const badges = [];
  const { check, inIris, openNow } = personIrisState(s.id);
  const doneSteps = progress.get(s.id) || new Set();
  const irisUrl = safeIrisUrl(s.iris_url);
  if (openNow) {
    const irisPill = document.createElement('span');
    irisPill.className = 'status-pill ok';
    irisPill.textContent = '✓ Open in IRIS';
    badges.push(irisPill);
  } else if (inIris) {
    if (irisUrl) {
      const link = document.createElement('a');
      link.className = 'status-pill ok';
      link.href = irisUrl;
      link.target = '_blank';
      link.rel = 'noopener';
      link.title = s.iris_id ? `Open ${s.iris_id} in IRIS` : 'Open in IRIS';
      link.textContent = '✓ In IRIS ↗';
      badges.push(link);
    } else {
      const irisPill = document.createElement('span');
      irisPill.className = 'status-pill ok';
      irisPill.textContent = '✓ In IRIS';
      badges.push(irisPill);
    }
  } else {
    const irisPill = document.createElement('span');
    if (doneSteps.has('individual')) {
      irisPill.className = 'status-pill ok';
      irisPill.textContent = '✓ Filled';
    } else if (check && check.state === 'checking') {
      irisPill.className = 'status-pill muted';
      irisPill.textContent = 'Checking IRIS…';
    } else if (check && check.state === 'done') {
      irisPill.className = 'status-pill accent';
      irisPill.textContent = 'Not in IRIS';
    } else if (check && check.state === 'need-form') {
      irisPill.className = 'status-pill warn';
      irisPill.textContent = 'Open 1 record in IRIS';
    } else if (check && check.state === 'error') {
      irisPill.className = 'status-pill warn';
      irisPill.textContent = 'IRIS check failed';
    }
    if (irisPill.textContent) badges.push(irisPill);
  }

  const enrolls = studentEnrollments.get(s.id);
  // Not the ones they left or were refused
  const courseCount = new Set((enrolls || [])
    .filter((e) => e.status !== 'withdrawn' && e.status !== 'rejected')
    .map((e) => e.course_id)).size;
  if (courseCount) {
    const cPill = document.createElement('span');
    cPill.className = 'status-pill muted';
    cPill.textContent = `${courseCount} ${courseCount === 1 ? 'course' : 'courses'}`;
    badges.push(cPill);
  }

  const outcome = outcomes.get(s.id);
  if (outcome && outcome.is_working) {
    const oPill = document.createElement('span');
    oPill.className = isFilled(s.id) ? 'status-pill ok' : 'status-pill warn';
    const emp = EMPLOYMENT_LABELS[outcome.employment_type];
    oPill.textContent = isFilled(s.id) ? 'Outcome entered ✓' : `Working${emp ? ` · ${emp}` : ''}`;
    badges.push(oPill);
  }
  $('sel-badges').replaceChildren(...badges);

  // Click-to-copy facts
  const facts = [];
  if (s.iris_id) facts.push(makeFactButton('IRIS ID', s.iris_id));
  const phone = toIrishLocalPhone(s.phone);
  if (phone) facts.push(makeFactButton('Phone', phone));
  if (s.email) facts.push(makeFactButton('Email', s.email));
  if (s.dob) facts.push(makeFactButton('DOB', formatDate(s.dob)));
  if (s.eircode) facts.push(makeFactButton('Eircode', s.eircode.trim().toUpperCase()));
  const reg = registeredText(s.id);
  if (reg) facts.push(makeFactButton('Reg', reg));
  if (s.address) {
    const fullAddr = [s.address.trim(), s.eircode && s.eircode.trim().toUpperCase()].filter(Boolean).join(', ');
    facts.push(makeFactButton('Address', fullAddr, { wide: true }));
  }
  $('sel-facts').replaceChildren(...facts);

  // Missing CRM fields
  const missing = [
    !s.phone && 'No phone',
    !s.email && 'No email',
    !s.dob && 'No DOB',
    !s.eircode && !s.address && 'No address',
    s.address && !s.eircode && 'No Eircode',
    firstRegistered.get(s.id) === null && 'No course registration',
  ].filter(Boolean);
  $('sel-missing').replaceChildren(...missing.map((text) => {
    const tag = document.createElement('span');
    tag.className = 'missing-tag';
    tag.textContent = text;
    return tag;
  }));
}

function renderTabs() {
  const s = currentStudent;
  if (!s) return;
  const done = progress.get(s.id) || new Set();
  const { inIris } = personIrisState(s.id);
  const regs = registrationsFound.get(s.id);
  const outcome = outcomes.get(s.id);
  const working = Boolean(outcome && outcome.is_working);
  const indDone = inIris || done.has('individual');
  const regDone = Boolean(regs && regs.length) || done.has('registration');
  const outDone = working && isFilled(s.id);

  const statusByTab = {
    individual: indDone ? 'st-ok' : 'st-next',
    interventions: (regDone || done.has('course')) ? 'st-ok' : (indDone ? 'st-next' : ''),
    outcome: !working ? 'na' : (outDone ? 'st-ok' : 'st-warn'),
  };

  for (const btn of $('action-tabs').querySelectorAll('button[data-tab]')) {
    const tab = btn.dataset.tab;
    btn.setAttribute('aria-selected', String(tab === activeTab));
    btn.className = statusByTab[tab] || '';
  }

  $('panel-individual').hidden = activeTab !== 'individual';
  $('panel-interventions').hidden = activeTab !== 'interventions';
  $('panel-outcome').hidden = activeTab !== 'outcome';

  // Highlight the right primary action button inside Interventions
  const coursePrimary = listMode === 'courses' || regDone;
  $('int-registration').classList.toggle('primary', !coursePrimary);
  $('int-course').classList.toggle('primary', coursePrimary);
}

// ---------- Interventions Panel (Registration & Courses) ----------
function renderInterventions(s) {
  const done = progress.get(s.id) || new Set();
  const regs = registrationsFound.get(s.id);
  const hasReg = Boolean(regs && regs.length);

  const regState = $('reg-state');
  if (hasReg) {
    regState.textContent = 'Found in IRIS ✓';
    regState.className = 'pill-state ok';
  } else if (done.has('registration')) {
    regState.textContent = 'Filled ✓';
    regState.className = 'pill-state ok';
  } else {
    regState.textContent = '';
    regState.className = 'pill-state';
  }

  const regDate = registeredText(s.id);
  $('reg-meta').textContent = !firstRegistered.has(s.id)
    ? 'Loading registration date…'
    : regDate
      ? `First CRM registration: ${regDate} (Action year ${localDateParts(firstRegistered.get(s.id))?.[0] || ''})`
      : 'No course registrations in CRM — Date of Intervention will stay blank.';

  const existing = $('reg-existing');
  if (hasReg) {
    existing.hidden = false;
    const nodes = [document.createTextNode(`Already recorded (${regs.map((r) => formatDate(r.date) || 'no date').join(', ')}):`)];
    regs.forEach((r, idx) => {
      const pair = document.createElement('span');
      pair.className = 'link-pair';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'mini-btn';
      openBtn.textContent = regs.length > 1 ? `Open #${idx + 1}` : 'Open in IRIS';
      openBtn.addEventListener('click', () => openRecordInIris(r.entity, r.id, r.url));
      const ext = makeExtLink(r.url, 'Open in new tab');
      pair.append(openBtn, ext);
      nodes.push(pair);
    });
    existing.replaceChildren(...nodes);
  } else {
    existing.hidden = true;
    existing.replaceChildren();
  }

  // Course intervention state & CRM courses list
  const courseState = $('course-state');
  courseState.textContent = done.has('course') ? 'Filled ✓' : '';
  courseState.className = done.has('course') ? 'pill-state ok' : 'pill-state';

  const box = $('student-courses');
  if (!studentEnrollments.has(s.id)) {
    const p = document.createElement('p');
    p.className = 'course-empty';
    p.textContent = 'Loading CRM courses…';
    box.replaceChildren(p);
  } else {
    const list = studentEnrollments.get(s.id);
    if (!list || !list.length) {
      const p = document.createElement('p');
      p.className = 'course-empty';
      p.textContent = list === undefined ? 'Could not load courses from CRM.' : 'No course enrollments in CRM yet.';
      box.replaceChildren(p);
    } else {
      box.replaceChildren(...list.map((enr) => {
        const item = document.createElement('div');
        item.className = `course-item${enr.id === selectedEnrollmentId ? ' selected' : ''}`;

        const selectBtn = document.createElement('button');
        selectBtn.type = 'button';
        selectBtn.className = 'course-select-btn';
        selectBtn.setAttribute('aria-pressed', String(enr.id === selectedEnrollmentId));
        const name = document.createElement('div');
        name.className = 'course-name';
        name.textContent = enr.course_name;

        const d = courseDateOf(enr);
        const meta = document.createElement('div');
        meta.className = 'course-meta';
        meta.textContent = [
          ENROLLMENT_STATUS_LABEL[enr.status] || enr.status,
          d ? formatDate(d) : '',
          enr.course_variant || '',
        ].filter(Boolean).join(' · ');
        selectBtn.append(name, meta);
        selectBtn.addEventListener('click', () => {
          if (selectedEnrollmentId === enr.id) pickCourseEnrollment(null);
          else pickCourseEnrollment(enr);
          renderInterventions(s);
        });

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'copy-mini';
        copyBtn.textContent = 'Copy';
        copyBtn.title = `Copy “${enr.course_name}”`;
        copyBtn.setAttribute('aria-label', `Copy ${enr.course_name}`);
        copyBtn.addEventListener('click', () => copyFact(enr.course_name, 'course name'));

        item.append(selectBtn, copyBtn);
        return item;
      }));
    }
  }
}

$('course-date').addEventListener('input', (e) => {
  courseDateDraft = readDateInput(e.target);
  $('course-date-clear').hidden = !courseDateDraft.typed;
  if (!courseDateDraft.typed.trim() || courseDateDraft.iso) e.target.classList.remove('bad');
});
$('course-date').addEventListener('blur', (e) => {
  courseDateDraft = readDateInput(e.target);
  if (courseDateDraft.iso) {
    courseDateDraft = typedDate(courseDateDraft.iso);
    e.target.value = courseDateDraft.typed;
    e.target.classList.remove('bad');
  } else {
    e.target.classList.toggle('bad', Boolean(courseDateDraft.typed.trim()));
  }
});
$('course-date-clear').addEventListener('click', () => {
  courseDateDraft = { iso: '', typed: '' };
  $('course-date').value = '';
  $('course-date').classList.remove('bad');
  $('course-date-clear').hidden = true;
});

// ---------- Job Outcome Panel ----------
const occupationList = () => (irisLists.occupation && irisLists.occupation.length ? irisLists.occupation : DEFAULT_OCCUPATION_OPTIONS);
const contractList = () => irisLists.contract || [];
const econStatusList = () => irisLists.economic_status || [];

function suggestInto(d) {
  d.suggestions = suggestOccupations(d.text, occupationList(), occupationMemory);
  d.occupation = d.occupationChosen
    ? matchOption(occupationList(), [d.occupation]) || ''
    : (d.suggestions[0] ? d.suggestions[0].option : '');
  d.contract = d.contractChosen
    ? matchOption(contractList(), [d.contract]) || ''
    : guessContract(d.employmentType, contractList(), contractMemory) || '';
}

function newDraft(studentId, outcome) {
  const start = typedDate(monthStart(outcome.started_month));
  const d = {
    studentId,
    source: outcome,
    text: (outcome.field_of_work || '').trim(),
    employmentType: outcome.employment_type,
    start,
    answeredAt: outcome.last_responded_at,
    intervention: typedDate(isoDate(localDateParts(outcome.last_responded_at) || localDateParts(Date.now()))),
    occupation: '',
    contract: '',
    economicStatus: '',
    caseNotes: '',
    caseNotesEdited: false,
    occupationChosen: false,
    contractChosen: false,
    suggestions: [],
  };
  suggestInto(d);
  return d;
}

function currentNoteText(d) {
  if (d.caseNotesEdited && d.caseNotes.trim()) return d.caseNotes.trim();
  return outcomeNote({ text: d.text, startDate: d.start.iso, employmentType: d.employmentType });
}

function setOptions(select, options, value, placeholder) {
  const wanted = ['', ...options];
  const shown = Array.from(select.options, (el) => el.value);
  if (shown.length !== wanted.length || shown.some((v, i) => v !== wanted[i]) || (select.options[0] && select.options[0].textContent !== placeholder)) {
    select.replaceChildren(makeOption('', placeholder), ...options.map((text) => makeOption(text, text)));
  }
  select.value = value;
}

function setDateBox(input, date, markInvalid = false) {
  if (document.activeElement !== input) input.value = date.typed;
  if (!date.typed.trim() || date.iso) input.classList.remove('bad');
  else if (markInvalid) input.classList.add('bad');
}

function whyText() {
  const hit = draft.suggestions.find((x) => x.option === draft.occupation);
  if (hit && hit.why.kind === 'remembered') return 'Remembered from your previous choice for this answer.';
  if (hit && hit.why.kind === 'similar') return `Matched your earlier choice for “${hit.why.text}”.`;
  if (hit) return `Suggested from “${hit.why.text}”. Changing it remembers your preference.`;
  if (draft.occupation) return draft.text ? 'Your choice — will be remembered for this answer.' : 'Your choice.';
  if (!draft.text) return 'No workplace recorded in CRM. Choose the occupational group.';
  return draft.suggestions.length
    ? 'Choose the occupational group.'
    : 'No automatic guess. Pick once and it will be remembered for similar answers.';
}

function renderOutcome() {
  const s = currentStudent;
  if (!s) return;
  const outcome = outcomes.get(s.id);
  const working = Boolean(outcome && outcome.is_working);
  $('outcome-form').hidden = !working;
  $('outcome-empty').hidden = working;

  if (!working) {
    draft = null;
    $('outcome-done').hidden = true;
    const answered = outcome && outcome.last_responded_at ? ` (answered ${answeredOn(outcome)})` : '';
    const msg = !outcomes.has(s.id)
      ? 'Loading outcome survey…'
      : outcome === undefined
        ? 'Could not load outcome survey from CRM.'
        : outcome && outcome.is_working === false
          ? `Not working${answered} — nothing to enter.`
          : 'No outcome survey answer recorded yet.';
    const p = document.createElement('p');
    p.textContent = msg;
    $('outcome-empty').replaceChildren(p);
    renderTabs();
    return;
  }

  if (!draft || draft.studentId !== s.id) {
    draft = newDraft(s.id, outcome);
    notesEditing = false;
  }

  // Hero quote card
  const quote = document.createElement('span');
  quote.className = 'quote';
  quote.textContent = draft.text ? `“${draft.text}”` : 'Workplace not specified';
  const meta = document.createElement('div');
  meta.className = 'hero-meta';
  if (outcome.employment_type && EMPLOYMENT_LABELS[outcome.employment_type]) {
    const pill = document.createElement('span');
    pill.className = 'status-pill accent';
    pill.textContent = EMPLOYMENT_LABELS[outcome.employment_type];
    meta.append(pill);
  }
  const since = monthName(monthStart(outcome.started_month));
  const detailText = [
    since ? `since ${since}` : '',
    outcome.last_responded_at ? `answered ${answeredOn(outcome)}` : '',
  ].filter(Boolean).join(' · ');
  if (detailText) meta.append(document.createTextNode(detailText));
  $('outcome-said').replaceChildren(quote, meta);

  // Occupation select + quick suggestion chips
  setOptions($('out-occupation'), occupationList(), draft.occupation, 'Choose…');
  const chips = draft.suggestions.length > 1 ? draft.suggestions.slice(0, 3) : [];
  $('out-chips').replaceChildren(
    ...chips.map((suggestion) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = suggestion.option === draft.occupation ? 'chip on' : 'chip';
      chip.textContent = suggestion.option;
      chip.addEventListener('click', () => {
        draft.occupation = suggestion.option;
        draft.occupationChosen = true;
        renderOutcome();
      });
      return chip;
    }),
  );
  $('out-why').textContent = whyText();

  // Contract type & dates
  const contracts = contractList();
  setOptions($('out-contract'), contracts, draft.contract, contracts.length ? 'Choose…' : 'Open IRIS form first');
  $('out-contract').disabled = !contracts.length;
  setDateBox($('out-start'), draft.start);
  setDateBox($('out-date'), draft.intervention);

  // Economic status override (shown for CE / TUS or unknown employment types)
  const autoMapped = Boolean(ECONOMIC_STATUS[draft.employmentType]);
  const econWrap = $('out-econ-wrap');
  econWrap.hidden = autoMapped && !draft.economicStatus;
  if (!econWrap.hidden) {
    const list = econStatusList();
    setOptions($('out-econ'), list, draft.economicStatus, list.length ? 'Choose on IRIS form…' : 'Open an IRIS intervention form to load options');
    $('out-econ').disabled = !list.length;
    $('out-econ-hint').textContent = draft.employmentType === 'ce_tus'
      ? 'CE / TUS has no single default in IRIS — pick the matching status above or directly on the form.'
      : 'CRM did not specify full-time/part-time — pick the status above or on the form.';
  }

  // Case notes preview / inline editor
  const noteStr = currentNoteText(draft);
  $('out-notes-preview').textContent = noteStr;
  $('out-notes-preview').hidden = notesEditing;
  $('out-notes-input').hidden = !notesEditing;
  if (notesEditing && document.activeElement !== $('out-notes-input')) {
    $('out-notes-input').value = noteStr;
  }
  $('out-notes-toggle').textContent = notesEditing ? 'Done' : 'Edit';
  $('out-notes-reset').hidden = !draft.caseNotesEdited;

  renderOutcomeDoneBar();
  renderTabs();
}

function findNextUnenteredWorking() {
  if (!workingAll.length) return null;
  const idx = workingAll.findIndex((s) => s.id === selectedId);
  for (let i = idx + 1; i < workingAll.length; i++) {
    if (!isFilled(workingAll[i].id)) return workingAll[i];
  }
  for (let i = 0; i < Math.max(0, idx); i++) {
    if (!isFilled(workingAll[i].id)) return workingAll[i];
  }
  return null;
}

function renderOutcomeDoneBar() {
  const s = currentStudent;
  if (!s) return;
  const done = isFilled(s.id);
  $('outcome-done').hidden = !done;
  if (!done) return;
  $('outcome-done-text').textContent = `✓ Entered in IRIS on ${filledOn(s.id)}`;
  const nextPending = listMode === 'working' ? findNextUnenteredWorking() : null;
  const nextBtn = $('outcome-next');
  nextBtn.hidden = !nextPending;
  if (nextPending) nextBtn.title = `Jump to ${fullName(nextPending)}`;
}

$('outcome-next').addEventListener('click', () => {
  const next = findNextUnenteredWorking();
  if (next) select(next.id);
});

$('outcome-undo').addEventListener('click', () => {
  if (!currentStudent) return;
  const { [currentStudent.id]: _gone, ...rest } = outcomeFilled;
  outcomeFilled = rest;
  chrome.storage.local.set({ outcomeFilled });
  updateMemorySummary();
  refreshWorkingBadge();
  if (listMode === 'working') applyWorkingFilterAndRender();
  renderPersonWorkspace();
  showToast('Outcome tick removed');
});

$('out-occupation').addEventListener('change', (e) => {
  if (!draft) return;
  draft.occupation = e.target.value;
  draft.occupationChosen = true;
  renderOutcome();
});

$('out-contract').addEventListener('change', (e) => {
  if (!draft) return;
  draft.contract = e.target.value;
  draft.contractChosen = true;
});

$('out-econ').addEventListener('change', (e) => {
  if (!draft) return;
  draft.economicStatus = e.target.value;
});

// Live input parsing so Ctrl+Enter never sends stale dates!
$('out-start').addEventListener('input', (e) => {
  if (!draft) return;
  draft.start = readDateInput(e.target);
  if (!draft.start.typed.trim() || draft.start.iso) e.target.classList.remove('bad');
  if (!draft.caseNotesEdited) $('out-notes-preview').textContent = currentNoteText(draft);
});
$('out-start').addEventListener('blur', (e) => {
  if (!draft) return;
  draft.start = readDateInput(e.target);
  if (draft.start.iso) draft.start = typedDate(draft.start.iso);
  setDateBox(e.target, draft.start, true);
  if (!draft.caseNotesEdited) $('out-notes-preview').textContent = currentNoteText(draft);
});

$('out-date').addEventListener('input', (e) => {
  if (!draft) return;
  draft.intervention = readDateInput(e.target);
  if (!draft.intervention.typed.trim() || draft.intervention.iso) e.target.classList.remove('bad');
});
$('out-date').addEventListener('blur', (e) => {
  if (!draft) return;
  draft.intervention = readDateInput(e.target);
  if (draft.intervention.iso) draft.intervention = typedDate(draft.intervention.iso);
  setDateBox(e.target, draft.intervention, true);
});

$('out-date-today').addEventListener('click', () => {
  if (!draft) return;
  draft.intervention = typedDate(isoDate(localDateParts(Date.now())));
  setDateBox($('out-date'), draft.intervention, true);
});

$('out-notes-toggle').addEventListener('click', () => {
  if (!draft) return;
  notesEditing = !notesEditing;
  if (notesEditing) {
    $('out-notes-input').value = currentNoteText(draft);
    renderOutcome();
    $('out-notes-input').focus();
  } else {
    renderOutcome();
  }
});

$('out-notes-input').addEventListener('input', (e) => {
  if (!draft) return;
  draft.caseNotes = e.target.value;
  draft.caseNotesEdited = true;
  $('out-notes-reset').hidden = false;
});

$('out-notes-reset').addEventListener('click', () => {
  if (!draft) return;
  draft.caseNotes = '';
  draft.caseNotesEdited = false;
  notesEditing = false;
  renderOutcome();
});

// ---------- IRIS Tab Communication & Navigation ----------
async function getActiveTab() {
  let [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

async function getIrisTabs() {
  const tabs = await chrome.tabs.query({ url: 'https://*.dynamics.com/*' });
  return tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
}

async function findIrisTab({ anyTab = false } = {}) {
  const active = await getActiveTab();
  if (active && isIrisUrl(active.url)) return { tab: active, isActive: true };
  if (!anyTab) return { tab: active || null, isActive: Boolean(active) };
  const iris = await getIrisTabs();
  if (iris.length) return { tab: iris[0], isActive: false };
  return { tab: active || null, isActive: Boolean(active) };
}

async function switchToIrisTab() {
  const iris = await getIrisTabs();
  if (!iris.length) {
    showToast('No IRIS tab found');
    return null;
  }
  const target = iris[0];
  await chrome.tabs.update(target.id, { active: true });
  if (target.windowId) {
    try { await chrome.windows.update(target.windowId, { focused: true }); } catch (e) { /* ignore */ }
  }
  showToast('Switched to IRIS');
  setTimeout(() => refreshFormInfo(true), 250);
  return target;
}

$('iris-switch').addEventListener('click', switchToIrisTab);

async function runInTab(tabId, func, args) {
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args });
  return result;
}

async function runInIris(func, args, { anyTab = false } = {}) {
  const { tab } = await findIrisTab({ anyTab });
  // A person's details go to IRIS only, never to another page that happens to be open
  if (!tab || !isIrisUrl(tab.url)) return { ok: false, error: 'no-form' };
  return runInTab(tab.id, func, args);
}

async function openRecordInIris(entity, id, fallbackUrl = '') {
  try {
    const { tab, isActive } = await findIrisTab({ anyTab: true });
    if (tab && isIrisUrl(tab.url)) {
      if (!isActive) {
        await chrome.tabs.update(tab.id, { active: true });
        if (tab.windowId) {
          try { await chrome.windows.update(tab.windowId, { focused: true }); } catch (e) { /* ignore */ }
        }
      }
      if (entity && id) {
        const result = await runInTab(tab.id, openIrisRecord, [entity, id]);
        if (result && result.ok) {
          showToast('Opening record in IRIS…');
          setTimeout(() => refreshFormInfo(true), 900);
          setTimeout(() => refreshFormInfo(true), 2200);
          return true;
        }
      }
      if (fallbackUrl) {
        await chrome.tabs.update(tab.id, { url: fallbackUrl });
        showToast('Opening record in IRIS…');
        return true;
      }
    }
  } catch (e) {
    // Fall through to opening URL in new tab.
  }
  if (fallbackUrl) {
    window.open(fallbackUrl, '_blank', 'noopener');
    return true;
  }
  showToast('Could not open IRIS record');
  return false;
}

// ---------- IRIS Lists Sync (Occupation, Contract, Economic Status) ----------
function takeLists(results) {
  let changed = false;
  for (const r of results) {
    if (!(r.key in irisLists) || !r.options || !r.options.length) continue;
    if (JSON.stringify(r.options) === JSON.stringify(irisLists[r.key])) continue;
    irisLists = { ...irisLists, [r.key]: r.options };
    changed = true;
  }
  if (!changed) return;
  chrome.storage.local.set({ irisLists });
  if (draft) suggestInto(draft);
  renderOutcome();
}

async function refreshIrisLists() {
  try {
    const result = await runInIris(fillIrisForm, [outcomeOptionFields(), true]);
    if (result && result.ok) takeLists(result.results);
    const econ = await runInIris(readIrisLookupOptions, [['Current Economic Status']]);
    if (econ && econ.ok && econ.options && econ.options.length) {
      takeLists([{ key: 'economic_status', options: econ.options }]);
    }
  } catch (e) {
    // Not an IRIS tab.
  }
}

function maybeRefreshCrm(minAgeMs = 15000) {
  if (!client || $('main').hidden) return;
  if (Date.now() - lastSearchAt < minAgeMs) return;
  refreshWorkingBadge();
  runSearch();
}

window.addEventListener('focus', () => {
  if (!$('main').hidden) {
    refreshFormInfo(true);
    if (draft) refreshIrisLists();
    maybeRefreshCrm(15000);
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !$('main').hidden) {
    refreshFormInfo(true);
    maybeRefreshCrm(15000);
  }
});

window.addEventListener('online', () => {
  if (!$('main').hidden) {
    refreshFormInfo(true);
    maybeRefreshCrm(0);
  }
});

// ---------- Unified Action Lock & Spinner ----------
function setActionButtonsDisabled(disabled) {
  for (const b of document.querySelectorAll('[data-action-btn]')) b.disabled = disabled;
}

function setBusyText(text) {
  if (busyButton) busyButton.textContent = text;
}

async function runAction(button, initialText, fn) {
  if (actionBusy) return;
  actionBusy = true;
  tabLockedByUser = true; // working here: a background check must not switch the tab
  busyButton = button;
  setActionButtonsDisabled(true);
  button.classList.add('busy');
  button.textContent = initialText;
  try {
    await fn();
  } finally {
    button.classList.remove('busy');
    button.textContent = button.dataset.label;
    busyButton = null;
    actionBusy = false;
    setActionButtonsDisabled(false);
  }
}

function markDone(id, step) {
  const steps = progress.get(id) || new Set();
  steps.add(step);
  progress.set(id, steps);
  if (id === selectedId) renderPersonWorkspace();
}

// ---------- Form Info Polling ----------
function absorbLearnedSchemas(info) {
  if (!info) return false;
  let learnedIndividual = false;
  let storageChanged = false;
  const patch = {};
  if (info.kind === 'intervention' && info.entity && info.entity !== interventionEntity) {
    interventionEntity = info.entity;
    patch.interventionEntity = interventionEntity;
    storageChanged = true;
  }
  if (info.kind === 'individual' && info.entity && info.entity !== individualEntity) {
    individualEntity = info.entity;
    patch.individualEntity = individualEntity;
    storageChanged = true;
  }
  if (info.individualSchema && JSON.stringify(info.individualSchema) !== JSON.stringify(individualSchema)) {
    const wasUnknown = !individualSchema;
    individualSchema = info.individualSchema;
    if (!individualEntity && individualSchema.entity) {
      individualEntity = individualSchema.entity;
      patch.individualEntity = individualEntity;
    }
    patch.individualSchema = individualSchema;
    storageChanged = true;
    if (wasUnknown) learnedIndividual = true;
  }
  if (info.registrationSchema && JSON.stringify(info.registrationSchema) !== JSON.stringify(registrationSchema)) {
    registrationSchema = info.registrationSchema;
    patch.registrationSchema = registrationSchema;
    storageChanged = true;
  }
  if (storageChanged) {
    chrome.storage.local.set(patch);
    updateMemorySummary();
  }
  return learnedIndividual;
}

async function readFormInfo() {
  try {
    const active = await getActiveTab();
    if (!active || !isIrisUrl(active.url)) return { kind: 'none' };
    const result = await runInTab(active.id, irisFormInfo, [individualEntity]);
    if (result) absorbLearnedSchemas(result);
    return result && result.kind ? result : { kind: 'none' };
  } catch (e) {
    return { kind: 'none' };
  }
}

async function refreshFormInfo(settle = false) {
  let info = { kind: 'none' };
  let learnedIndividual = false;
  const active = await getActiveTab();

  if (active && isIrisUrl(active.url)) {
    try {
      const result = await runInTab(active.id, irisFormInfo, [individualEntity]);
      if (result && result.kind) {
        info = result;
        if (absorbLearnedSchemas(result)) learnedIndividual = true;
      } else {
        info = { kind: 'page' };
      }
    } catch (e) {
      const msg = String((e && e.message) || e || '');
      info = /cannot access|permission|host|blocked|not allowed/i.test(msg)
        ? { kind: 'blocked', error: msg }
        : { kind: 'page' };
    }
  } else {
    const others = (await getIrisTabs()).filter((t) => !active || t.id !== active.id);
    if (others.length) {
      info = { kind: 'elsewhere' };
      // On a fresh install (or upgrade from pre-irisId schema), learn schemas quietly from any open IRIS tab in the background.
      if (!individualSchema || !individualSchema.f || !individualSchema.f.irisId || !registrationSchema) {
        for (const tab of others.slice(0, 4)) {
          try {
            const bg = await runInTab(tab.id, irisFormInfo, [individualEntity]);
            if (bg && absorbLearnedSchemas(bg)) learnedIndividual = true;
          } catch (e) {
            // Tab may still be loading or sleeping.
          }
        }
      }
    }
  }

  const changed = info.kind !== formInfo.kind
    || info.isNew !== formInfo.isNew
    || (info.recordId || '') !== (formInfo.recordId || '')
    || (info.recordName || '') !== (formInfo.recordName || '')
    || (info.irisId || '') !== (formInfo.irisId || '')
    || (info.recordUrl || '') !== (formInfo.recordUrl || '')
    || (info.error || '') !== (formInfo.error || '');
  if (changed && !settle) {
    const same = pendingInfo
      && pendingInfo.kind === info.kind
      && pendingInfo.isNew === info.isNew
      && (pendingInfo.recordId || '') === (info.recordId || '')
      && (pendingInfo.irisId || '') === (info.irisId || '');
    pendingInfo = info;
    if (!same) return;
  }
  pendingInfo = null;
  formInfo = info;
  if (changed) {
    renderFormInfo();
    if (info.kind === 'intervention' && draft) refreshIrisLists();
  }

  // Auto-save Individual ID & direct link to CRM as soon as a matching Individual is saved in IRIS.
  if (
    currentStudent
    && info.kind === 'individual'
    && !info.isNew
    && info.irisId
    && doesFormMatchStudent(info.formPerson, currentStudent)
  ) {
    if (!currentStudent.iris_id || (currentStudent.iris_id === info.irisId && !currentStudent.iris_url && info.recordUrl)) {
      saveIrisLinkToCrm(currentStudent, info.irisId, info.recordUrl);
    }
    const existingCheck = dupChecks.get(currentStudent.id);
    if (existingCheck && existingCheck.state === 'done' && !existingCheck.matches.some(isStrongMatch)) {
      checkDuplicates(currentStudent.id);
    }
  }

  // Auto-run or auto-retry duplicate check when IRIS becomes ready or schema is learned.
  if (selectedId && info.kind !== 'none' && info.kind !== 'blocked') {
    const cur = dupChecks.get(selectedId);
    const shouldCheck = !cur
      || cur.state === 'no-iris'
      || (cur.state === 'need-form' && (info.kind === 'individual' || Boolean(individualSchema)))
      || (learnedIndividual && cur.state !== 'done' && cur.state !== 'checking');
    if (shouldCheck) checkDuplicates(selectedId);
  }
}

// ---------- CRM IRIS ID Sync ----------
function applyStudentIrisLocally(studentId, irisId, irisUrl) {
  const patch = (row) => {
    if (!row || row.id !== studentId) return;
    if (irisId) row.iris_id = irisId;
    if (irisUrl) row.iris_url = irisUrl;
  };
  patch(currentStudent);
  for (const s of students) patch(s);
  for (const s of workingAll) patch(s);
}

async function saveIrisLinkToCrm(student, irisId, irisUrl, { silent = false, overwrite = false } = {}) {
  const cleanId = String(irisId || '').trim();
  const cleanUrl = safeIrisUrl(irisUrl) || null;
  if (!client || !student || !cleanId || !irisColumnsSupported) return { ok: false };
  if (student.iris_id === cleanId && (!cleanUrl || student.iris_url === cleanUrl)) return { ok: true, skipped: true };
  if (!overwrite && student.iris_id && student.iris_id !== cleanId) return { ok: false, conflict: true };
  if (irisSyncInFlight.has(student.id)) return { ok: false, busy: true };

  irisSyncInFlight.add(student.id);
  try {
    const payload = { iris_id: cleanId };
    if (cleanUrl) payload.iris_url = cleanUrl;
    const { error } = await client.from('students').update(payload).eq('id', student.id);
    if (error) {
      if (isMissingIrisColumnError(error)) {
        irisColumnsSupported = false;
      } else if (!silent) {
        showToast(`Could not save IRIS ID: ${error.message}`);
      }
      return { ok: false, error };
    }
    applyStudentIrisLocally(student.id, cleanId, cleanUrl);
    if (!silent) showToast(`Saved IRIS ID ${cleanId} to CRM`);
    if (activeView === 'list') renderResults();
    if (currentStudent && currentStudent.id === student.id) {
      lastDuplicatesSig = '';
      renderPersonCard(currentStudent);
      renderDuplicates();
      renderTabs();
    }
    return { ok: true };
  } finally {
    irisSyncInFlight.delete(student.id);
  }
}

function setBulkSyncProgress(text, pct = null, show = true) {
  const wrap = $('iris-sync-progress');
  wrap.hidden = !show;
  $('iris-sync-text').textContent = text;
  if (pct !== null) $('iris-sync-fill').style.width = `${Math.max(0, Math.min(100, pct))}%`;
}

async function ensureBulkSyncIrisTab() {
  const active = await getActiveTab();
  const irisTabs = await getIrisTabs();
  const candidates = [];
  if (active && isIrisUrl(active.url)) candidates.push(active);
  for (const t of irisTabs) {
    if (!candidates.some((c) => c.id === t.id)) candidates.push(t);
  }
  if (!candidates.length) return { error: 'Open IRIS in a browser tab first.' };
  // Try learning individualSchema (or upgrading an older cached schema without f.irisId) from any open IRIS tab.
  if (!individualSchema || !individualSchema.f || !individualSchema.f.irisId) {
    for (const tab of candidates) {
      try {
        const info = await runInTab(tab.id, irisFormInfo, [individualEntity]);
        if (info) absorbLearnedSchemas(info);
        if (individualSchema && individualSchema.f && individualSchema.f.irisId) break;
      } catch (e) {
        // Ignore sleeping tab.
      }
    }
  }
  if (!individualSchema) {
    return { error: 'Open any Individual record in IRIS once so the panel learns IRIS fields, then try again.' };
  }
  return { tab: candidates[0] };
}

async function runBulkIrisSync() {
  if (bulkSyncRunning || !client) return;
  bulkSyncRunning = true;
  bulkSyncCancel = false;
  const btn = $('iris-sync-btn');
  const stopBtn = $('iris-sync-stop');
  btn.disabled = true;
  btn.textContent = 'Syncing…';
  stopBtn.hidden = false;
  stopBtn.disabled = false;

  try {
    setBulkSyncProgress('Checking CRM & IRIS…', 0, true);
    // Probe whether migration 112 (iris_id / iris_url) has been applied.
    const probe = await client.from('students').select('id, iris_id, iris_url').limit(1);
    if (probe.error) {
      if (isMissingIrisColumnError(probe.error)) {
        irisColumnsSupported = false;
        setBulkSyncProgress('Run migration 112 (iris_id / iris_url) in Supabase first.', 0, true);
      } else {
        setBulkSyncProgress(`CRM error: ${probe.error.message}`, 0, true);
      }
      return;
    }
    irisColumnsSupported = true;

    const iris = await ensureBulkSyncIrisTab();
    if (iris.error) {
      setBulkSyncProgress(iris.error, 0, true);
      return;
    }

    // Load every CRM student missing an iris_id or iris_url in bounded pages of 1000.
    const toSync = [];
    for (let from = 0; ; from += 1000) {
      if (bulkSyncCancel) break;
      const { data, error } = await client
        .from('students')
        .select(COLUMNS)
        .or('iris_id.is.null,iris_url.is.null')
        .order('created_at', { ascending: false })
        .order('id', { ascending: true })
        .range(from, from + 999);
      if (error) {
        setBulkSyncProgress(`Could not load CRM students: ${error.message}`, 0, true);
        return;
      }
      const rows = data || [];
      toSync.push(...rows);
      if (rows.length < 1000) break;
    }

    if (bulkSyncCancel) {
      setBulkSyncProgress('Sync stopped.', 0, true);
      return;
    }
    if (!toSync.length) {
      setBulkSyncProgress('All CRM students already have an IRIS ID and link.', 100, true);
      return;
    }

    const total = toSync.length;
    const BATCH_SIZE = 8;
    let checked = 0;
    let linked = 0;
    let ambiguous = 0;
    let notFound = 0;
    let nameDiffers = 0;
    let errors = 0;

    for (let i = 0; i < total; i += BATCH_SIZE) {
      if (bulkSyncCancel) break;
      const slice = toSync.slice(i, i + BATCH_SIZE);
      const queries = slice.map((s) => ({ studentId: s.id, ...duplicateQuery(s) }));
      let batchRes;
      try {
        batchRes = await runInTab(iris.tab.id, findIrisBatch, [queries, individualSchema]);
      } catch (e) {
        batchRes = { ok: false, error: String((e && e.message) || e) };
      }

      if (!batchRes || !batchRes.ok) {
        errors += slice.length;
        checked += slice.length;
        setBulkSyncProgress(`Checked ${checked} / ${total} · ${linked} linked (${batchRes && batchRes.error ? batchRes.error : 'IRIS error'})`, Math.round((checked / total) * 100), true);
        if (batchRes && (batchRes.error === 'no-form' || batchRes.error === 'not-individual')) break;
        continue;
      }

      if (batchRes.schema) {
        absorbLearnedSchemas({ kind: 'individual', entity: batchRes.schema.entity, individualSchema: batchRes.schema });
      }

      const byId = new Map(slice.map((s) => [s.id, s]));
      for (const item of batchRes.results || []) {
        if (bulkSyncCancel) break;
        const stu = byId.get(item.studentId);
        if (!stu) continue;
        const matches = (item.strongMatches || []).filter((m) => m.irisId);
        if (!matches.length) {
          notFound++;
          continue;
        }
        // Multiple distinct IRIS records matched — never guess in bulk mode.
        const distinctIds = [...new Set(matches.map((m) => m.id.toLowerCase()))];
        if (distinctIds.length > 1) {
          ambiguous++;
          continue;
        }
        const match = matches[0];
        // Email or phone alone may be a family member's record: leave those for a person to check
        if (!isLinkableMatch(match)) {
          nameDiffers++;
          continue;
        }
        const cleanUrl = safeIrisUrl(match.url) || null;
        if (!stu.iris_id) {
          const payload = { iris_id: match.irisId };
          if (cleanUrl) payload.iris_url = cleanUrl;
          const { error } = await client.from('students').update(payload).eq('id', stu.id).is('iris_id', null);
          if (error) {
            errors++;
          } else {
            linked++;
            applyStudentIrisLocally(stu.id, match.irisId, cleanUrl);
          }
        } else if (
          stu.iris_id.trim().toLowerCase() === match.irisId.trim().toLowerCase()
          && !stu.iris_url
          && cleanUrl
        ) {
          const { error } = await client.from('students').update({ iris_url: cleanUrl }).eq('id', stu.id).is('iris_url', null);
          if (error) {
            errors++;
          } else {
            linked++;
            applyStudentIrisLocally(stu.id, stu.iris_id, cleanUrl);
          }
        }
      }

      checked += slice.length;
      const pct = Math.round((checked / total) * 100);
      const parts = [`Scanning ${checked} / ${total}`, `${linked} linked`];
      if (ambiguous) parts.push(`${ambiguous} multiple matches skipped`);
      if (nameDiffers) parts.push(`${nameDiffers} name differs, check by hand`);
      setBulkSyncProgress(parts.join(' · '), pct, true);
    }

    const summary = [
      bulkSyncCancel ? `Stopped at ${checked}/${total}` : `Done (${checked} checked)`,
      `${linked} linked`,
      `${notFound} not in IRIS`,
      ambiguous ? `${ambiguous} multiple matches skipped` : '',
      nameDiffers ? `${nameDiffers} name differs, check by hand` : '',
      errors ? `${errors} errors` : '',
    ].filter(Boolean).join(' · ');
    setBulkSyncProgress(summary, bulkSyncCancel ? Math.round((checked / total) * 100) : 100, true);
    if (linked > 0) {
      showToast(`Linked ${linked} IRIS ${linked === 1 ? 'ID' : 'IDs'} to CRM`);
      runSearch();
      if (currentStudent && activeView === 'person') {
        lastDuplicatesSig = '';
        renderPersonWorkspace();
      }
    }
  } finally {
    bulkSyncRunning = false;
    bulkSyncCancel = false;
    btn.disabled = false;
    btn.textContent = 'Sync existing IRIS IDs';
    stopBtn.hidden = true;
  }
}

$('iris-sync-btn').addEventListener('click', () => { runBulkIrisSync(); });
$('iris-sync-stop').addEventListener('click', () => {
  bulkSyncCancel = true;
  $('iris-sync-stop').disabled = true;
});

function renderFormInfo() {
  const bar = $('iris-bar');
  const text = $('iris-text');
  const switchBtn = $('iris-switch');
  const known = formInfo.kind === 'individual' || formInfo.kind === 'intervention';

  bar.dataset.state = known
    ? 'active'
    : (formInfo.kind === 'page' || formInfo.kind === 'other')
      ? 'page'
      : formInfo.kind === 'elsewhere'
        ? 'elsewhere'
        : formInfo.kind === 'blocked'
          ? 'blocked'
          : 'none';

  switchBtn.hidden = formInfo.kind !== 'elsewhere';

  if (known) {
    const strong = document.createElement('strong');
    if (formInfo.kind === 'individual') {
      strong.textContent = formInfo.isNew
        ? 'New Individual'
        : (formInfo.recordName || 'Individual');
    } else {
      strong.textContent = `${formInfo.isNew ? 'New ' : ''}Intervention`;
    }
    text.replaceChildren('IRIS: ', strong);
  } else if (formInfo.kind === 'blocked') {
    text.textContent = 'IRIS blocked — allow Site access in extensions';
  } else {
    text.textContent = {
      other: 'IRIS: another form',
      page: 'IRIS is open (no form)',
      elsewhere: 'IRIS is open in another tab',
    }[formInfo.kind] || 'IRIS is not open';
  }

  if (currentStudent && activeView === 'person') {
    renderPersonCard(currentStudent);
    renderDuplicates();
    renderTabs();
  }
}

setInterval(() => {
  if (document.visibilityState === 'visible' && !$('main').hidden) {
    refreshFormInfo();
    maybeRefreshCrm(60000);
  }
}, 2200);
chrome.tabs.onActivated.addListener(() => { if (!$('main').hidden) refreshFormInfo(true); });
chrome.tabs.onUpdated.addListener((_tabId, change) => {
  if ((change.status === 'complete' || change.url) && !$('main').hidden) refreshFormInfo(true);
});

// ---------- Duplicates & Registrations Lookups ----------
async function checkDuplicates(id) {
  const s = (currentStudent && currentStudent.id === id) ? currentStudent : students.find((x) => x.id === id);
  if (!s) return;
  const confirmed = Boolean(dupChecks.get(id) && dupChecks.get(id).confirmed);
  dupChecks.set(id, { state: 'checking', confirmed });
  if (id === selectedId) {
    renderPersonCard(s);
    renderDuplicates();
  }

  // Collect candidate IRIS tabs (active IRIS tab first, then other open IRIS tabs).
  const active = await getActiveTab();
  const irisTabs = await getIrisTabs();
  const candidates = [];
  if (active && isIrisUrl(active.url)) candidates.push(active);
  for (const t of irisTabs) {
    if (!candidates.some((c) => c.id === t.id)) candidates.push(t);
  }

  if (!candidates.length) {
    dupChecks.set(id, { state: 'no-iris', confirmed });
    if (id === selectedId) {
      renderPersonCard(s);
      renderDuplicates();
    }
    return;
  }

  const query = duplicateQuery(s);
  let result = null;
  for (const tab of candidates) {
    try {
      const attempt = await runInTab(tab.id, findIrisDuplicates, [query, individualSchema]);
      result = attempt;
      if (attempt && attempt.ok) break;
      // If we don't know the schema yet, try any other open IRIS tab in case an Individual form is open there.
      if (!individualSchema && attempt && (attempt.error === 'no-form' || attempt.error === 'not-individual')) continue;
      break;
    } catch (e) {
      result = { ok: false, error: String((e && e.message) || e) };
    }
  }

  if (result && result.ok) {
    dupChecks.set(id, { state: 'done', matches: result.matches, confirmed });
    if (result.schema) {
      absorbLearnedSchemas({ kind: 'individual', entity: result.schema.entity, individualSchema: result.schema });
    }
    const strongMatches = result.matches.filter(isStrongMatch);
    const ids = [...new Set(strongMatches.map((m) => m.id))];
    if (ids.length === 1) {
      lookUpRegistrations(id, ids[0]);
      const match = strongMatches[0];
      if (match.irisId && isLinkableMatch(match) && (!s.iris_id || (s.iris_id === match.irisId && !s.iris_url && match.url))) {
        saveIrisLinkToCrm(s, match.irisId, match.url);
      }
    }
  } else if (!result || result.error === 'no-form' || result.error === 'not-individual') {
    dupChecks.set(id, { state: 'need-form', confirmed });
  } else {
    dupChecks.set(id, { state: 'error', error: result.error, confirmed });
  }
  if (id === selectedId) {
    maybeRefineInitialTab();
    renderPersonCard(s);
    renderDuplicates();
    renderTabs();
  }
}

async function lookUpRegistrations(studentId, individualRecordId) {
  if (!registrationSchema || !individualEntity) return;
  let found;
  try {
    found = await runInIris(findIrisRegistrations, [individualEntity, registrationSchema, individualRecordId], { anyTab: true });
  } catch (e) {
    return;
  }
  if (!found || !found.ok) return;
  registrationsFound.set(studentId, found.matches);
  if (studentId === selectedId && currentStudent) {
    maybeRefineInitialTab();
    renderInterventions(currentStudent);
    renderTabs();
  }
}

const WHY_TEXT = { email: 'email', phone: 'phone', name: 'name', 'date of birth': 'DOB' };

function makeExtLink(url, title = 'Open in new tab') {
  const a = document.createElement('a');
  a.className = 'ext-link';
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener';
  a.title = title;
  a.setAttribute('aria-label', title);
  a.textContent = '↗';
  return a;
}

function matchDisplayTitle(m) {
  const label = m.fullName && m.irisId && m.name === m.irisId
    ? `${m.fullName} · ${m.irisId}`
    : (m.irisId && m.name && m.name !== m.irisId ? `${m.name} · ${m.irisId}` : (m.name || m.irisId || '(no name)'));
  return label;
}

function renderDuplicates() {
  const box = $('dup');
  const s = currentStudent;
  const found = selectedId ? dupChecks.get(selectedId) : null;
  const check = found || null;
  const sig = JSON.stringify([selectedId, check, formInfo.kind, formInfo.recordId, s && s.iris_id, s && s.iris_url]);
  if (sig === lastDuplicatesSig) return;
  lastDuplicatesSig = sig;

  box.hidden = !check;
  if (!check) {
    box.replaceChildren();
    return;
  }

  if (check.state === 'checking') {
    box.className = 'dup-card info';
    box.textContent = 'Checking IRIS for existing records…';
    return;
  }
  if (check.state === 'no-iris') {
    box.className = 'dup-card info';
    const head = document.createElement('div');
    head.className = 'dup-head';
    head.textContent = 'IRIS is not open in this browser window/profile.';
    const foot = document.createElement('p');
    foot.className = 'dup-foot';
    foot.textContent = 'Open IRIS in a tab in this same Edge/Chrome profile to check whether this person already exists.';
    const actions = document.createElement('div');
    actions.className = 'dup-actions';
    actions.append(makeActionBtn('Check again', () => {
      refreshFormInfo(true);
      if (selectedId) checkDuplicates(selectedId);
    }));
    box.replaceChildren(head, foot, actions);
    return;
  }
  if (check.state === 'need-form') {
    box.className = 'dup-card warn';
    const head = document.createElement('div');
    head.className = 'dup-head';
    head.textContent = 'One-time IRIS setup in this browser';
    const foot = document.createElement('p');
    foot.className = 'dup-foot';
    foot.textContent = 'Open any Individual record (or New Individual) in IRIS once so the panel learns IRIS fields. After that, duplicate checks work automatically from any IRIS page.';
    const actions = document.createElement('div');
    actions.className = 'dup-actions';
    if (formInfo.kind === 'elsewhere') actions.append(makeActionBtn('Switch to IRIS', switchToIrisTab, true));
    actions.append(makeActionBtn('Check again', () => {
      refreshFormInfo(true);
      if (selectedId) checkDuplicates(selectedId);
    }, formInfo.kind !== 'elsewhere'));
    box.replaceChildren(head, foot, actions);
    return;
  }
  if (check.state === 'error') {
    box.className = 'dup-card warn';
    const head = document.createElement('div');
    head.className = 'dup-head';
    head.textContent = 'Could not check IRIS';
    const foot = document.createElement('p');
    foot.className = 'dup-foot';
    foot.textContent = /cannot access|permission|host|blocked|not allowed/i.test(check.error || '')
      ? `${check.error}. Check Site access for “CRM → IRIS” in edge://extensions (allow on *.dynamics.com).`
      : `IRIS returned: ${check.error || 'unknown error'}.`;
    const actions = document.createElement('div');
    actions.className = 'dup-actions';
    actions.append(makeActionBtn('Retry', () => {
      refreshFormInfo(true);
      if (selectedId) checkDuplicates(selectedId);
    }, true));
    box.replaceChildren(head, foot, actions);
    return;
  }
  if (!check.matches.length) {
    box.className = 'dup-card ok';
    box.textContent = '✓ Not in IRIS yet — no matching email, phone or name found.';
    return;
  }

  // Distinguish: is the currently open IRIS record THIS exact person?
  const currentRecordId = (formInfo.kind === 'individual' && formInfo.recordId) ? formInfo.recordId.toLowerCase() : '';
  const openMatch = currentRecordId
    ? check.matches.find((m) => isStrongMatch(m) && m.id.toLowerCase() === currentRecordId)
    : null;

  if (openMatch && check.matches.filter(isStrongMatch).length === 1) {
    box.className = 'dup-card ok';
    const head = document.createElement('div');
    head.className = 'dup-head';
    const label = document.createElement('span');
    label.textContent = openMatch.irisId
      ? `✓ Open in IRIS right now (${openMatch.irisId}).`
      : '✓ This person’s record is open in IRIS right now.';
    const rightBtns = document.createElement('div');
    rightBtns.className = 'dup-match-actions';
    if (s && irisColumnsSupported && openMatch.irisId && s.iris_id && s.iris_id !== openMatch.irisId) {
      rightBtns.append(makeActionBtn('Update CRM ID', () => saveIrisLinkToCrm(s, openMatch.irisId, openMatch.url, { overwrite: true })));
    } else if (s && irisColumnsSupported && openMatch.irisId && !s.iris_id && !isLinkableMatch(openMatch)) {
      // Not saved automatically (the name differs): the person confirms it is the same individual
      rightBtns.append(makeActionBtn('Save ID to CRM', () => saveIrisLinkToCrm(s, openMatch.irisId, openMatch.url)));
    }
    const goBtn = document.createElement('button');
    goBtn.type = 'button';
    goBtn.className = 'mini-btn';
    const outcome = s && outcomes.get(s.id);
    const goOutcome = Boolean(outcome && outcome.is_working && !isFilled(s.id));
    goBtn.textContent = goOutcome ? 'Outcome →' : 'Interventions →';
    goBtn.addEventListener('click', () => switchTab(goOutcome ? 'outcome' : 'interventions', true));
    rightBtns.append(goBtn);
    head.append(label, rightBtns);
    box.replaceChildren(head);
    return;
  }

  const strong = check.matches.some(isStrongMatch);
  box.className = strong ? 'dup-card warn' : 'dup-card info';
  const head = document.createElement('div');
  head.className = 'dup-head';
  head.textContent = strong
    ? (check.matches.length > 1 ? 'Already in IRIS — matching records found:' : 'Already in IRIS — matching record found:')
    : 'Same name found in IRIS (different contact details):';

  const ul = document.createElement('ul');
  ul.className = 'dup-matches';
  for (const m of check.matches) {
    const li = document.createElement('li');
    li.className = 'dup-match';

    const info = document.createElement('div');
    info.className = 'dup-match-info';
    const nameEl = document.createElement('div');
    nameEl.className = 'dup-match-name';
    const isHere = Boolean(currentRecordId && m.id.toLowerCase() === currentRecordId);
    nameEl.textContent = `${matchDisplayTitle(m)}${isHere ? ' (open now)' : ''}`;
    const sub = document.createElement('div');
    sub.className = 'dup-match-sub';
    const details = [m.email, m.phone, formatDate(m.dob)].filter(Boolean).join(' · ');
    const why = m.why.map((w) => WHY_TEXT[w] || w).join(', ');
    sub.textContent = `${details ? `${details} · ` : ''}same ${why}`;
    info.append(nameEl, sub);

    const actions = document.createElement('div');
    actions.className = 'dup-match-actions';
    if (s && irisColumnsSupported && m.irisId && s.iris_id !== m.irisId) {
      const linkBtn = makeActionBtn(
        s.iris_id ? 'Update CRM ID' : 'Link to CRM',
        () => saveIrisLinkToCrm(s, m.irisId, m.url, { overwrite: true }),
      );
      actions.append(linkBtn);
    }
    if (!isHere) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'mini-btn primary';
      openBtn.textContent = 'Open in IRIS';
      openBtn.addEventListener('click', () => openRecordInIris(m.entity || individualEntity, m.id, m.url));
      actions.append(openBtn);
    }
    actions.append(makeExtLink(m.url, 'Open in new browser tab'));

    li.append(info, actions);
    ul.append(li);
  }

  const nodes = [head, ul];
  if (strong) {
    const foot = document.createElement('p');
    foot.className = 'dup-foot';
    if (check.confirmed) {
      foot.textContent = 'Unlocked — press Fill IRIS form to create a new record anyway.';
    } else {
      foot.append(check.stopped ? 'Nothing was filled. Open the record above, or ' : 'Open the existing record instead of creating a duplicate. If this is someone else, ');
      const anyway = document.createElement('button');
      anyway.type = 'button';
      anyway.className = 'link-xs';
      anyway.textContent = 'fill anyway';
      anyway.addEventListener('click', () => {
        check.confirmed = true;
        lastDuplicatesSig = '';
        renderDuplicates();
        $('fill').click();
      });
      foot.append(anyway, '.');
    }
    nodes.push(foot);
  }
  box.replaceChildren(...nodes);
}

// ---------- Filling Forms in IRIS ----------
function say(report, text, cls = '', actions = []) {
  const li = document.createElement('li');
  li.className = cls;
  const span = document.createElement('span');
  span.textContent = text;
  li.append(span);
  if (actions.length) {
    const row = document.createElement('div');
    row.className = 'error-actions';
    row.append(...actions);
    li.append(row);
  }
  report.replaceChildren(li);
}

function makeActionBtn(text, onClick, primary = false) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = primary ? 'mini-btn primary' : 'mini-btn';
  btn.textContent = text;
  btn.addEventListener('click', onClick);
  return btn;
}

$('fill').addEventListener('click', () => {
  const id = selectedId;
  if (!id) return;
  runAction($('fill'), 'Checking IRIS…', () => fillNewIndividual(id));
});

async function fillNewIndividual(id) {
  const known = dupChecks.get(id);
  if (known && known.state === 'done' && !known.confirmed && known.matches.some(isStrongMatch)) {
    known.stopped = true;
    lastDuplicatesSig = '';
    renderDuplicates();
    return;
  }
  if (!(await ensureNewIndividualForm($('fill-report')))) return;
  if (id !== selectedId) return;

  const prior = dupChecks.get(id);
  if (!(prior && prior.confirmed)) {
    setBusyText('Checking duplicates…');
    await checkDuplicates(id);
    const check = dupChecks.get(id);
    if (id !== selectedId) return;
    if (check && check.state === 'done' && check.matches.some(isStrongMatch)) {
      check.stopped = true;
      lastDuplicatesSig = '';
      renderDuplicates();
      return;
    }
  }
  setBusyText('Filling fields…');
  await fillIndividual();
}

async function ensureNewIndividualForm(report) {
  const info = await readFormInfo();
  if (info.kind === 'individual' && info.isNew) return true;
  if (info.kind === 'none') {
    const others = await chrome.tabs.query({ url: 'https://*.dynamics.com/*' });
    if (others.length) {
      say(report, 'IRIS is open in another tab. Switch to it, then press Fill IRIS form again.', 'error', [
        makeActionBtn('Switch to IRIS', switchToIrisTab, true),
      ]);
      return false;
    }
    say(report, 'Open IRIS in this tab first, then press Fill IRIS form again.', 'error');
    return false;
  }
  if (!individualEntity) {
    say(report, 'Open any individual’s form in IRIS once so the panel learns where IRIS keeps individuals. After that this button works from any IRIS page.', 'error');
    return false;
  }
  say(report, 'Opening a new Individual form in IRIS…', 'progress');
  setBusyText('Opening form…');
  let opened;
  try {
    opened = await runInIris(openIrisNewForm, [individualEntity]);
  } catch (e) {
    opened = null;
  }
  if (!opened || !opened.ok) {
    say(report, 'Open IRIS in this tab first, then press Fill IRIS form again.', 'error');
    return false;
  }
  for (let waited = 0; waited < 20000; waited += 500) {
    await pause(500);
    const now = await readFormInfo();
    if (now.kind === 'individual' && now.isNew) {
      await pause(1500);
      report.replaceChildren();
      formInfo = now;
      renderFormInfo();
      return true;
    }
  }
  say(report, 'The new Individual form did not open in time. Click New in IRIS, then press Fill IRIS form again.', 'error');
  return false;
}

async function ensureInterventionForm(s, report) {
  const info = await readFormInfo();
  if (info.kind === 'intervention' && info.isNew) {
    // Opened by hand, maybe from somebody else's record
    const ids = personIrisState(s.id).strongMatches.map((m) => m.id.toLowerCase());
    if (!info.linkedId || !ids.length || ids.includes(info.linkedId)) return true;
    say(
      report,
      `The new intervention open in IRIS is for ${info.linkedName || 'someone else'}, not ${fullName(s)}. Nothing was filled. Close it, then press the button again.`,
      'error',
    );
    return false;
  }

  if (info.kind === 'none') {
    const others = await chrome.tabs.query({ url: 'https://*.dynamics.com/*' });
    if (others.length) {
      say(report, 'IRIS is open in another tab. Switch to it first, then try again.', 'error', [
        makeActionBtn('Switch to IRIS', switchToIrisTab, true),
      ]);
      return false;
    }
    say(report, 'Open IRIS in this tab first, then press the button again.', 'error');
    return false;
  }

  let opened = null;
  if (info.kind === 'individual') {
    say(report, 'Opening a new Individual Intervention for this person…', 'progress');
    setBusyText('Opening form…');
    opened = await runInIris(openIrisIntervention, [
      interventionEntity || null,
      { first: (s.first_name || '').trim(), last: (s.last_name || '').trim() },
    ]);
    if (!opened || !opened.ok) {
      if (opened && opened.error === 'other-person') {
        const { strongMatches } = personIrisState(s.id);
        const actions = strongMatches.length === 1
          ? [makeActionBtn(`Open ${fullName(s)} in IRIS`, () => openRecordInIris(strongMatches[0].entity || individualEntity, strongMatches[0].id, strongMatches[0].url), true)]
          : [];
        say(
          report,
          `IRIS currently shows ${opened.name || 'someone else'}, not ${fullName(s)}. Open ${fullName(s)} first so nothing is linked to the wrong person.`,
          'error',
          actions,
        );
        return false;
      }
      const why = {
        unsaved: 'Save the individual in IRIS first, then press the button again.',
        'unknown-entity': 'Could not detect the interventions table. Open any New Individual Intervention form once, then this works automatically.',
      }[opened && opened.error] || `Could not open a new intervention (${(opened && opened.error) || 'unknown error'}).`;
      say(report, why, 'error');
      return false;
    }
  } else {
    // On an IRIS list, dashboard, a saved intervention (never filled over) or another page: launch directly if we have a single strong match!
    if ((dupChecks.get(s.id) || {}).state !== 'done') {
      setBusyText('Finding in IRIS…');
      await checkDuplicates(s.id);
    }
    const { check, strongMatches } = personIrisState(s.id);
    if (!check || check.state !== 'done') {
      say(report, `Could not look up ${fullName(s)} in IRIS. Open their Individual record there, then press the button again.`, 'error');
      return false;
    }
    if (!strongMatches.length) {
      say(report, `${fullName(s)} is not in IRIS yet. Create and save their Individual record first.`, 'error', [
        makeActionBtn('Go to Individual tab', () => switchTab('individual', true), true),
      ]);
      return false;
    }
    if (strongMatches.length > 1) {
      say(report, `Multiple IRIS records match ${fullName(s)}. Open the right record from the Individual tab first.`, 'error', [
        makeActionBtn('Go to Individual tab', () => switchTab('individual', true), true),
      ]);
      return false;
    }
    const match = strongMatches[0];
    say(report, `Opening a new Individual Intervention for ${match.name || fullName(s)}…`, 'progress');
    setBusyText('Opening form…');
    opened = await runInIris(openIrisInterventionForRecord, [
      interventionEntity || null,
      match.entity || individualEntity,
      match.id,
      match.name || fullName(s),
    ]);
    if (!opened || !opened.ok) {
      const why = {
        'unknown-entity': 'Could not detect the interventions table. Open any New Individual Intervention form once, then this works from any IRIS page.',
      }[opened && opened.error] || `Could not open a new intervention (${(opened && opened.error) || 'unknown error'}).`;
      say(report, why, 'error');
      return false;
    }
  }

  if (opened.entity && opened.entity !== interventionEntity) {
    interventionEntity = opened.entity;
    chrome.storage.local.set({ interventionEntity });
  }
  for (let waited = 0; waited < 20000; waited += 500) {
    await pause(500);
    const now = await readFormInfo();
    if (now.kind === 'intervention' && now.isNew) {
      await pause(1500);
      report.replaceChildren();
      formInfo = now;
      renderFormInfo();
      return true;
    }
  }
  say(report, 'The new intervention form did not open in time. Open it manually, then press the button again.', 'error');
  return false;
}

const filledForText = (s, result) => `${result && result.ok ? 'IRIS form filled' : 'Could not fill the IRIS form'} for ${fullName(s)}`;

async function fillFromPanel(report, buildFields, after, intervention = false, precheck = null, step = '') {
  const s = currentStudent;
  if (!s) return;
  try {
    if (intervention && !(await ensureInterventionForm(s, report))) return;
    if (precheck && !(await precheck(s, report))) return;
    if (!firstRegistered.has(s.id) || firstRegistered.get(s.id) === undefined) {
      await loadStudentEnrollments(s.id);
    }
    setBusyText('Filling fields…');
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !isIrisUrl(tab.url)) {
      renderReport(report, { ok: false, error: 'no-form' });
      return;
    }
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: fillIrisForm,
      args: [buildFields(s, firstRegistered.get(s.id))],
    });
    if (result && result.ok && after) await after(result, tab, s);
    if (step && result && result.ok && result.results.some((r) => r.status === 'filled')) markDone(s.id, step);
    // The report belongs to this person: not under somebody picked meanwhile
    if (s.id !== selectedId) return showToast(filledForText(s, result));
    renderReport(report, result, {}, step);
  } catch (e) {
    renderReport(report, { ok: false, error: String(e && e.message || e) });
  }
}

async function fillIndividual() {
  await fillFromPanel($('fill-report'), (s, at) => toIrisFields(s, at, staffName), async (result, tab, s) => {
    const query = autoAddressQuery(s);
    if (query) setBusyText('Auto Address…');
    result.address = await typeAddress(tab.id, query);
  }, false, null, 'individual');
}

$('int-registration').addEventListener('click', () => {
  if (!currentStudent) return;
  runAction($('int-registration'), 'Checking IRIS…', () =>
    fillFromPanel(
      $('int-report'),
      (_s, at) => interventionFields('registration', at, new Date(), staffName),
      null,
      true,
      checkRegistration,
      'registration',
    ));
});

async function checkRegistration(s, report) {
  if (registrationConfirmed.delete(s.id)) return true;
  setBusyText('Checking duplicates…');
  let found;
  try {
    found = await runInIris(findIrisRegistrations, [individualEntity || null]);
  } catch (e) {
    found = null;
  }
  if (found && found.ok) {
    if (found.schema && JSON.stringify(found.schema) !== JSON.stringify(registrationSchema)) {
      registrationSchema = found.schema;
      chrome.storage.local.set({ registrationSchema });
    }
    registrationsFound.set(s.id, found.matches);
    if (s.id === selectedId) {
      renderInterventions(s);
      renderTabs();
    }
  }
  if (!found || !found.ok || !found.matches.length) return true;

  const dates = found.matches.map((m) => formatDate(m.date) || 'no date').join(', ');
  const actions = [];
  found.matches.forEach((m, i) => {
    actions.push(makeActionBtn(
      found.matches.length > 1 ? `Open #${i + 1}` : 'Open in IRIS',
      () => openRecordInIris(m.entity, m.id, m.url),
    ));
    actions.push(makeExtLink(m.url, 'Open in new tab'));
  });
  const anyway = document.createElement('button');
  anyway.type = 'button';
  anyway.className = 'link-xs';
  anyway.textContent = 'Fill anyway';
  anyway.addEventListener('click', () => {
    registrationConfirmed.add(s.id);
    $('int-registration').click();
  });
  actions.push(anyway);

  say(
    report,
    `${found.name || fullName(s)} already has ${found.matches.length > 1 ? 'registrations' : 'a registration'} in IRIS (${dates}). Nothing was filled — close this form without saving.`,
    'error',
    actions,
  );
  return false;
}

$('int-course').addEventListener('click', () => {
  if (!currentStudent) return;
  const typed = $('course-date').value.trim();
  const parsed = parseTypedDate(typed);
  if (typed && !parsed) {
    $('course-date').classList.add('bad');
    $('course-date').focus();
    say($('int-report'), 'Invalid course date — enter as dd/mm/yyyy or clear the date box.', 'error');
    return;
  }
  courseDateDraft = parsed ? typedDate(parsed) : { iso: '', typed: '' };
  // Kept from the click: another person can be picked while the IRIS form opens
  const courseDate = courseDateDraft.iso || null;
  runAction($('int-course'), 'Checking IRIS…', () =>
    fillFromPanel(
      $('int-report'),
      (_s, at) => interventionFields('course', at, new Date(), staffName, courseDate),
      null,
      true,
      null,
      'course',
    ));
});

$('int-outcome').addEventListener('click', () => {
  if (!draft) return;
  // Sync latest live input values before sending (e.g. if triggered via Ctrl+Enter)
  draft.start = readDateInput($('out-start'));
  draft.intervention = readDateInput($('out-date'));
  if (notesEditing) draft.caseNotes = $('out-notes-input').value;

  if (draft.start.typed.trim() && !draft.start.iso) {
    setDateBox($('out-start'), draft.start, true);
    $('out-start').focus();
    say($('outcome-report'), 'Invalid employment start date — enter as dd/mm/yyyy.', 'error');
    return;
  }
  if (draft.intervention.typed.trim() && !draft.intervention.iso) {
    setDateBox($('out-date'), draft.intervention, true);
    $('out-date').focus();
    say($('outcome-report'), 'Invalid intervention date — enter as dd/mm/yyyy.', 'error');
    return;
  }
  runAction($('int-outcome'), 'Checking IRIS…', fillOutcome);
});

function rememberOutcomeChoices(sent, results) {
  const filled = (key) => results.some((r) => r.key === key && r.status === 'filled');
  if (sent.text && sent.occupation && filled('occupation')) {
    occupationMemory = { ...occupationMemory, [occupationKey(sent.text)]: { option: sent.occupation, text: sent.text } };
  }
  if (sent.contract && filled('contract')) {
    contractMemory = { ...contractMemory, [sent.employmentType || 'unknown']: sent.contract };
  }
  chrome.storage.local.set({ occupationMemory, contractMemory });
  updateMemorySummary();
  if (draft) suggestInto(draft);
}

async function fillOutcome() {
  if (!draft || !currentStudent) return;
  // Another person can be picked while the IRIS form opens: this answer is still the one to fill
  const own = draft;
  const person = currentStudent;
  const report = $('outcome-report');
  try {
    if (!(await ensureInterventionForm(person, report))) return;
    setBusyText('Reading IRIS lists…');
    await refreshIrisLists();
    if (own !== draft) suggestInto(own);
    setBusyText('Filling outcome…');
    const sent = {
      ...own,
      startDate: own.start.iso,
      interventionDate: own.intervention.iso,
      staffName,
      economicStatus: own.economicStatus,
      caseNotes: own.caseNotesEdited ? own.caseNotes : undefined,
    };
    const result = await runInIris(fillIrisForm, [outcomeFields(sent)]);
    if (result && result.ok) {
      takeLists(result.results);
      rememberOutcomeChoices(sent, result.results);
      if (result.results.some((r) => ['economic_status', 'employment_start', 'occupation', 'status_change'].includes(r.key) && r.status === 'filled')) {
        outcomeFilled = { ...outcomeFilled, [sent.studentId]: new Date().toISOString() };
        chrome.storage.local.set({ outcomeFilled });
        markDone(sent.studentId, 'outcome');
        updateMemorySummary();
        refreshWorkingBadge();
        if (listMode === 'working') applyWorkingFilterAndRender();
        renderPersonWorkspace();
      }
    }
    if (person.id !== selectedId) return showToast(filledForText(person, result));
    const econHint = own.employmentType === 'ce_tus'
      ? 'CE / TUS: choose Current Economic Status above or on the form'
      : 'not set in CRM — choose Current Economic Status above or on the form';
    renderReport(report, result, {
      intervention_date: 'no date: type it above as dd/mm/yyyy',
      economic_status: econHint,
      employment_start: 'no date: type it above as dd/mm/yyyy',
      occupation: 'not chosen: choose it above or on the form',
      contract: 'not chosen: choose it above or on the form',
    }, 'outcome');
  } catch (e) {
    renderReport(report, { ok: false, error: String(e && e.message || e) });
  }
}

async function typeAddress(tabId, query) {
  if (!query) return 'skipped';
  try {
    const frames = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'MAIN',
      func: typeAutoAddress,
      args: [query],
    });
    const found = frames.map((f) => f.result);
    return found.includes('picked') ? 'picked' : found.includes('typed') ? 'typed' : 'not-found';
  } catch (e) {
    return 'not-found';
  }
}

// ---------- Reports ----------
const STATUS_TEXT = {
  filled: 'filled',
  empty: 'nothing in the CRM',
  'not-found': 'field not found on the form',
  error: 'IRIS refused the value',
  kept: 'already filled, left as is',
  choose: 'more than one option, choose by hand',
  'no-match': 'no matching option in IRIS, choose by hand',
  'other-year': 'filled with another year, check it',
  cleared: 'IRIS cleared the value, fill it by hand',
};

const AFTER_TEXT = {
  individual: 'Review & save in IRIS, then continue to Registration.',
  registration: 'Review the form and save it in IRIS.',
  course: 'Pick the course details on the form and save in IRIS.',
  outcome: 'Review the form and save it in IRIS.',
};

function renderReport(list, result, emptyText = {}, step = '') {
  const item = (text, cls) => {
    const li = document.createElement('li');
    li.textContent = text;
    li.className = cls;
    return li;
  };
  if (!result || !result.ok) {
    const message = result && result.error === 'no-form'
      ? 'Open IRIS in this tab first, then press the button again.'
      : `Could not fill: ${(result && result.error) || 'unknown error'}. Is the IRIS tab active?`;
    list.replaceChildren(item(message, 'error'));
    return;
  }

  const lines = result.results.map((r) => ({
    status: r.status,
    text: `${FIELD_NAMES[r.key] || r.key}: ${(r.status === 'empty' && emptyText[r.key]) || STATUS_TEXT[r.status]}${r.message ? ` (${r.message})` : ''}`,
  }));
  if (result.address === 'picked') lines.push({ status: 'filled', text: 'Auto Address: single match picked — check the address lines' });
  if (result.address === 'typed') lines.push({ status: 'choose', text: 'Auto Address: pick the address from the IRIS dropdown' });
  if (result.address === 'not-found') lines.push({ status: 'not-found', text: 'Auto Address: box not found — enter Eircode manually' });

  const filled = lines.filter((l) => l.status === 'filled').length;
  const issues = lines.filter((l) => l.status !== 'filled' && l.status !== 'kept');

  const summary = document.createElement('li');
  summary.className = issues.length ? 'summary has-issues' : 'summary';
  const ok = document.createElement('span');
  ok.className = 'ok';
  ok.textContent = `✓ ${filled} filled`;
  summary.append(ok);
  if (issues.length) {
    const warn = document.createElement('span');
    warn.className = 'warn';
    warn.textContent = `⚠ ${issues.length} to check`;
    summary.append(warn);
  }

  const out = [summary, ...issues.map((l) => item(l.text, 'issue'))];

  const details = document.createElement('details');
  const label = document.createElement('summary');
  label.textContent = `All ${lines.length} fields`;
  const all = document.createElement('ul');
  all.append(...lines.map((l) => item(l.text, l.status)));
  if (result.address === 'not-found' && result.frames && result.frames.length) {
    all.append(item(`Frames on page: ${result.frames.join(', ')}`, 'kept'));
  }
  details.append(label, all);
  const more = document.createElement('li');
  more.append(details);
  out.push(more);

  const nextRow = document.createElement('li');
  nextRow.className = 'next-row';
  const hint = document.createElement('span');
  hint.textContent = AFTER_TEXT[step] || 'Check the form and save in IRIS.';
  nextRow.append(hint);
  if (step === 'individual') {
    nextRow.append(makeActionBtn('Interventions →', () => switchTab('interventions', true)));
  }
  out.push(nextRow);

  list.replaceChildren(...out);
}

// ---------- Keyboard Navigation ----------
$('search').addEventListener('keydown', (e) => {
  if (!students.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const step = e.key === 'ArrowDown' ? 1 : -1;
    focusIndex = Math.max(0, Math.min(students.length - 1, (focusIndex < 0 && step < 0 ? 0 : focusIndex + step)));
    renderResults();
    const li = $('results').children[focusIndex];
    if (li) li.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    const s = students[focusIndex >= 0 ? focusIndex : 0];
    if (s) select(s.id);
  }
});

function isTypingTarget(el) {
  return Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable));
}

document.addEventListener('keydown', (e) => {
  if ($('main').hidden) return;

  // Ctrl+K or '/' focuses search from anywhere
  if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') || (e.key === '/' && !isTypingTarget(document.activeElement))) {
    e.preventDefault();
    toggleSettings(false);
    setView('list');
    const input = $('search');
    input.focus();
    input.select();
    return;
  }

  // Escape closes settings -> clears search -> returns to list
  if (e.key === 'Escape') {
    if (!$('settings').hidden) {
      e.preventDefault();
      toggleSettings(false);
      return;
    }
    if (activeView === 'list' && document.activeElement === $('search') && $('search').value) {
      e.preventDefault();
      $('search-clear').click();
      return;
    }
    if (activeView === 'person') {
      e.preventDefault();
      setView('list');
      return;
    }
  }

  // Alt+Left / Alt+Right (or [ / ] outside inputs): Prev / Next person in queue
  if (activeView === 'person' && !e.ctrlKey && !e.metaKey) {
    if ((e.altKey && e.key === 'ArrowLeft') || (!e.altKey && e.key === '[' && !isTypingTarget(document.activeElement))) {
      e.preventDefault();
      stepQueue(-1);
      return;
    }
    if ((e.altKey && e.key === 'ArrowRight') || (!e.altKey && e.key === ']' && !isTypingTarget(document.activeElement))) {
      e.preventDefault();
      stepQueue(1);
      return;
    }
  }

  // Ctrl+Enter / Cmd+Enter runs the active tab's primary fill button
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && activeView === 'person' && currentStudent) {
    const panel = activeTab === 'individual'
      ? $('panel-individual')
      : activeTab === 'interventions'
        ? $('panel-interventions')
        : $('panel-outcome');
    const btn = panel.querySelector('button.primary[data-action-btn]') || panel.querySelector('button[data-action-btn]');
    if (btn && !btn.disabled && !panel.hidden && !btn.closest('[hidden]')) {
      e.preventDefault();
      btn.click();
    }
  }
});

start();
