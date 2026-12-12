/* ───────────────────────────────────────────────────────────────────
   1. IndexedDB
   ─────────────────────────────────────────────────────────────────── */
const DB = (() => {
  let _db = null;
  let _openPromise = null;

  const DAYS = 'sessions_by_date';
  const REVISION = 'sessions_revision';
  let knownRevision = null;

  function open() {
    if (_db) return Promise.resolve(_db);
    if (_openPromise) return _openPromise;
    _openPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('workout_log_v1', 2);
      req.onupgradeneeded = e => {
        const db = e.target.result;
        const tx = req.transaction;
        const kv = db.objectStoreNames.contains('kv') ? tx.objectStore('kv') : db.createObjectStore('kv');
        const days = db.createObjectStore(DAYS);
        const legacy = kv.get(CONFIG.SESSIONS);
        legacy.onsuccess = () => {
          if (legacy.result == null) return;
          try {
            if (!Array.isArray(legacy.result)) throw new Error('Archivio sessioni non valido');
            for (const session of legacy.result) {
              if (!isRealISODate(session?.date) || typeof session.raw !== 'string') throw new Error('Sessione non valida');
              days.add(session, session.date); // una data duplicata annulla l'intero upgrade
            }
            kv.put(1, REVISION);
            kv.delete(CONFIG.SESSIONS);
          } catch { tx.abort(); }
        };
      };
      req.onsuccess = e => {
        _db = e.target.result;
        _db.onversionchange = () => {
          _db.close();
          _db = null;
          _openPromise = null;
        };
        resolve(_db);
      };
      req.onerror = () => {
        _openPromise = null;
        reject(req.error || new Error('Apertura archivio locale non riuscita'));
      };
      req.onblocked = () => showToast('Chiudi le altre finestre di Ledger per aggiornare il diario', 8000);
    });
    return _openPromise;
  }

  async function getMany(keys) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const withDays = keys.includes(CONFIG.SESSIONS);
      const tx = db.transaction(withDays ? ['kv', DAYS] : 'kv', 'readonly');
      const store = tx.objectStore('kv');
      const values = {};
      const revision = withDays ? store.get(REVISION) : null;
      keys.forEach(key => {
        const req = key === CONFIG.SESSIONS ? tx.objectStore(DAYS).getAll() : store.get(key);
        req.onsuccess = () => { values[key] = req.result ?? null; };
      });
      tx.oncomplete = () => {
        if (withDays) {
          knownRevision = revision.result || 0;
          // Distingue la prima apertura da un quaderno svuotato esplicitamente.
          if (!knownRevision && !values[CONFIG.SESSIONS]?.length) values[CONFIG.SESSIONS] = null;
        }
        resolve(values);
      };
      tx.onerror = () => reject(tx.error || new Error('Lettura archivio locale non riuscita'));
      tx.onabort = () => reject(tx.error || new Error('Lettura archivio locale interrotta'));
    });
  }

  async function get(key) {
    const values = await getMany([key]);
    return values[key];
  }

  async function setMany(values) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const withDays = Object.hasOwn(values, CONFIG.SESSIONS);
      const tx = db.transaction(withDays ? ['kv', DAYS] : 'kv', 'readwrite');
      const store = tx.objectStore('kv');
      let revision;
      try {
        for (const [key, value] of Object.entries(values)) {
          if (key !== CONFIG.SESSIONS) { store.put(value, key); continue; }
          const days = tx.objectStore(DAYS);
          days.clear();
          for (const session of value) {
            if (!isRealISODate(session?.date) || typeof session.raw !== 'string') throw new Error('Sessione non valida');
            days.add(session, session.date);
          }
          const read = store.get(REVISION);
          read.onsuccess = () => {
            revision = (read.result || 0) + 1;
            store.put(revision, REVISION);
          };
        }
      } catch (error) {
        tx.abort();
        reject(error);
        return;
      }
      tx.oncomplete = () => {
        if (withDays) knownRevision = revision;
        resolve();
      };
      tx.onerror = () => reject(tx.error || new Error('Scrittura archivio locale non riuscita'));
      tx.onabort = () => reject(tx.error || new Error('Scrittura archivio locale interrotta'));
    });
  }

  async function set(key, value) {
    return setMany({ [key]: value });
  }

  // Aggiorna una sola data con read-modify-write dentro la stessa transazione.
  // Così una scheda con State obsoleto non può riscrivere l'intero archivio e
  // cancellare le altre giornate. Sessione e bozza cambiano atomicamente.
  async function mutateWorkout(date, session, draftRaw, options = {}) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const withDay = session !== undefined;
      const tx = db.transaction(withDay ? ['kv', DAYS] : 'kv', 'readwrite');
      const store = tx.objectStore('kv');
      const days = withDay ? tx.objectStore(DAYS) : null;
      const dayReq = days?.get(date);
      const revisionReq = withDay ? store.get(REVISION) : null;
      const draftReq = store.get(CONFIG.DRAFT);
      let result, revision;
      let pending = withDay ? 3 : 1;

      const apply = () => {
        if (--pending) return;
        try {
          const currentSession = dayReq?.result || null;
          const storedDraft = draftReq.result;
          let drafts = {};
          if (storedDraft && typeof storedDraft === 'object') {
            if (typeof storedDraft.date === 'string' && typeof storedDraft.raw === 'string') {
              drafts[storedDraft.date] = storedDraft.raw;
            } else {
              drafts = Object.fromEntries(Object.entries(storedDraft)
                .filter(([d, raw]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && typeof raw === 'string' && raw.trim()));
            }
          }

          let nextSession = session;
          let nextDraftRaw = draftRaw;
          let merged = false, conflicted = false;
          let draftMerged = false, draftPreserved = false;
          if (session && options.protectConcurrent) {
            const candidateRaw = String(session.raw || '').trim();
            const currentSessionRaw = String(currentSession?.raw || '').trim();
            const currentDraftRaw = String(drafts[date] || '').trim();
            const recoveryBase = options.recoveryEntry?.baseKnown === true
              ? String(options.recoveryEntry.baseRaw || '').trim() : null;
            const draftContainsSession = !currentSessionRaw ||
              (`\n${currentDraftRaw}\n`).includes(`\n${currentSessionRaw}\n`);
            const sessionBaseKnown = options.recoveryEntry?.sessionBaseKnown === true;
            const sessionBaseMatches = sessionBaseKnown
              ? currentSessionRaw === String(options.recoveryEntry.sessionBaseRaw || '').trim()
              : draftContainsSession;
            const resolvingKnownDraft = !!currentDraftRaw && recoveryBase === currentDraftRaw &&
              sessionBaseMatches;
            let durableRaw = resolvingKnownDraft ? currentDraftRaw : currentSessionRaw;
            if (!resolvingKnownDraft && currentDraftRaw &&
                currentDraftRaw !== candidateRaw && currentDraftRaw !== currentSessionRaw) {
              durableRaw = mergeWithoutDataLoss(durableRaw, currentDraftRaw, null).raw;
            }
            const reconciled = mergeConcurrentWorkoutRaw(
              durableRaw,
              candidateRaw,
              options.recoveryEntry || null,
            );
            const reconciledRaw = reconciled.raw.trim();
            if (reconciledRaw !== candidateRaw) {
              const lines = parseAllLines(reconciledRaw);
              const bodyWeights = lines.filter(line => line.type === 'bw');
              const exercises = lines.filter(line => line.type === 'exercise');
              const canCommitMerged = reconciled.safeToCommit !== false &&
                !lines.some(line => line.type === 'invalid') &&
                bodyWeights.length <= 1 && (exercises.length > 0 || bodyWeights.length === 1);
              merged = true;
              if (canCommitMerged) {
                nextSession = {
                  date,
                  raw: reconciledRaw,
                  exercises,
                  bodyWeight: bodyWeights[0]?.weight ?? null,
                };
                nextDraftRaw = null;
              } else {
                // Due versioni entrambe importanti ma non combinabili (per
                // esempio due pesi corporei): la sessione corrente resta e
                // l'unione viene conservata come bozza da risolvere.
                nextSession = undefined;
                nextDraftRaw = reconciledRaw;
                conflicted = true;
              }
            }
          }

          if (withDay) {
            revision = revisionReq.result || 0;
            const missedChanges = revision !== knownRevision;
            if (nextSession !== undefined && (nextSession?.raw ?? null) !== (currentSession?.raw ?? null)) {
              if (nextSession) days.put(nextSession, date);
              else days.delete(date);
              store.put(++revision, REVISION);
            }
            if (missedChanges) {
              // Un’altra scheda ha modificato lo storico dopo la nostra ultima lettura.
              const all = days.getAll();
              all.onsuccess = () => { result.sessions = all.result; };
            }
          }
          const previousDraft = drafts[date];
          if (nextDraftRaw !== undefined) {
            const currentDraftRaw = typeof drafts[date] === 'string' ? drafts[date] : '';
            if (typeof nextDraftRaw === 'string' && nextDraftRaw.trim()) {
              if (options.protectDraft && currentDraftRaw.trim() !== nextDraftRaw.trim()) {
                const reconciledDraft = mergeWithoutDataLoss(
                  currentDraftRaw,
                  nextDraftRaw,
                  options.recoveryEntry || null,
                );
                nextDraftRaw = reconciledDraft.raw;
                draftMerged = reconciledDraft.merged || nextDraftRaw.trim() !== String(draftRaw || '').trim();
              }
              drafts[date] = nextDraftRaw;
            } else if (Object.hasOwn(options, 'expectedDraftRaw')) {
              const expected = typeof options.expectedDraftRaw === 'string'
                ? options.expectedDraftRaw.trim() : '';
              if (currentDraftRaw.trim() === expected) delete drafts[date];
              else draftPreserved = true;
            } else {
              delete drafts[date];
            }
          }

          if (drafts[date] !== previousDraft) store.put(drafts, CONFIG.DRAFT);
          result = { session: nextSession === undefined ? currentSession : nextSession,
            drafts, merged, conflicted, draftMerged, draftPreserved };
        } catch (error) {
          try { tx.abort(); } catch {}
          reject(error);
        }
      };

      if (dayReq) dayReq.onsuccess = apply;
      if (revisionReq) revisionReq.onsuccess = apply;
      draftReq.onsuccess = apply;
      tx.oncomplete = () => {
        if (withDay) knownRevision = revision;
        resolve(result);
      };
      tx.onerror = () => reject(tx.error || new Error('Salvataggio allenamento non riuscito'));
      tx.onabort = () => reject(tx.error || new Error('Salvataggio allenamento interrotto'));
    });
  }

  return { open, get, getMany, set, setMany, mutateWorkout };
})();

/* ───────────────────────────────────────────────────────────────────
   2. Stato
   ─────────────────────────────────────────────────────────────────── */
// MUSCLE_GROUPS v2: mappa frazionaria per esercizio ({BP:{petto:1,tricipiti:.5}}).
// La v1 (stringa piatta "petto") resta solo come sorgente di migrazione.
// EX_OPTS: opzioni per esercizio — notazione serie@ripetizioni (inv) e tara.
const CONFIG = { SESSIONS: 'sessions_v1', GLOSSARY: 'glossary_v1', MUSCLE_GROUPS: 'musclegroups_v2', MUSCLE_GROUPS_V1: 'musclegroups_v1', DRAFT: 'draft_v1', EX_OPTS: 'exopts_v1' };

const State = {
  sessions: [],
  glossary: {},
  muscleGroups: {},
  exOpts: {},               // per sigla: { inv: bool, tara: kg }
  contoAperto: null,        // voce dell'anteprima con il conto set per set aperto
  pendingDrafts: {},
  palette: null,            // sigla con la tavolozza muscoli aperta (vista Nomi)
  fileHandle: null,
  fileName: null,
  currentTab: 'log',
  trendMetric: 'peak',
};

// Journal sincrono: IndexedDB su iOS può essere sospeso prima che una promise
// termini. Ogni battuta viene quindi specchiata subito in localStorage e il
// journal viene cancellato soltanto dopo tx.oncomplete su IndexedDB.
const RECOVERY_KEY = 'workout_log_recovery_v1';
const RECOVERY_PREFIX = RECOVERY_KEY + ':';
let _recoveryJournal = null;
let _hydrationState = 'loading'; // loading | ready | error
let _hydrationPromise = null;
let _inputRevision = 0;
const _inputRevisionByDate = new Map();
const _inputBaseRawByDate = new Map();
const _durableDraftRawByDate = new Map();
let _localWriteChain = Promise.resolve();
let _journalAvailable = true;
let _journalErrorShown = false;
const _durableRawByDate = new Map();

function getRecoveryJournal() {
  if (_recoveryJournal) return _recoveryJournal;
  _recoveryJournal = {};
  try {
    if (typeof localStorage === 'undefined') return _recoveryJournal;
    const addEntry = (date, entry) => {
      const raw = typeof entry === 'string' ? entry : entry?.raw;
      const updatedAt = typeof entry === 'object' && Number.isFinite(entry?.updatedAt) ? entry.updatedAt : 0;
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && typeof raw === 'string' && raw.trim()) {
        const baseKnown = typeof entry === 'object' && entry?.baseKnown === true && typeof entry?.baseRaw === 'string';
        const sessionBaseKnown = typeof entry === 'object' && entry?.sessionBaseKnown === true &&
          typeof entry?.sessionBaseRaw === 'string';
        const normalized = {
          raw,
          updatedAt,
          baseKnown,
          ...(baseKnown ? { baseRaw: entry.baseRaw } : {}),
          sessionBaseKnown,
          ...(sessionBaseKnown ? { sessionBaseRaw: entry.sessionBaseRaw } : {}),
        };
        if (!_recoveryJournal[date] || updatedAt >= _recoveryJournal[date].updatedAt) {
          _recoveryJournal[date] = normalized;
        }
      }
    };

    // Formato legacy a oggetto unico, letto soltanto per migrazione.
    const parsed = JSON.parse(localStorage.getItem(RECOVERY_KEY) || '{}');
    if (parsed && typeof parsed === 'object') {
      for (const [date, entry] of Object.entries(parsed)) addEntry(date, entry);
    }
    // Una chiave per data evita che due schede si cancellino reciprocamente
    // il journal facendo read-modify-write dello stesso oggetto globale.
    if (Number.isInteger(localStorage.length) && typeof localStorage.key === 'function') {
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (!key?.startsWith(RECOVERY_PREFIX)) continue;
        const date = key.slice(RECOVERY_PREFIX.length);
        try { addEntry(date, JSON.parse(localStorage.getItem(key) || 'null')); } catch {}
      }
    }
    // Materializza il vecchio oggetto aggregato una volta sola. Ogni chiave
    // viene confrontata singolarmente, così la migrazione non riscrive mai
    // le altre date con uno snapshot obsoleto.
    if (parsed && typeof parsed === 'object' && Object.keys(parsed).length) {
      for (const [date, entry] of Object.entries(_recoveryJournal)) {
        let current = null;
        try { current = JSON.parse(localStorage.getItem(RECOVERY_PREFIX + date) || 'null'); } catch {}
        const currentAt = Number.isFinite(current?.updatedAt) ? current.updatedAt : -1;
        if (currentAt < entry.updatedAt) {
          localStorage.setItem(RECOVERY_PREFIX + date, JSON.stringify(entry));
        }
      }
      localStorage.removeItem(RECOVERY_KEY);
    }
  } catch { _journalAvailable = false; }
  return _recoveryJournal;
}

function writeRecoveryDate(date, entry) {
  try {
    if (typeof localStorage !== 'undefined') {
      if (entry) localStorage.setItem(RECOVERY_PREFIX + date, JSON.stringify(entry));
      else localStorage.removeItem(RECOVERY_PREFIX + date);
      _journalAvailable = true;
      return true;
    }
  } catch { _journalAvailable = false; }
  _journalAvailable = false;
  return false;
}

function refreshRecoveryJournalBeforeMutation() {
  // localStorage e' condiviso tra schede: se l'ultima scrittura locale era
  // riuscita, si riparte sempre dal valore piu' fresco prima del merge.
  if (_journalAvailable && typeof localStorage !== 'undefined') {
    _recoveryJournal = null;
  }
  return getRecoveryJournal();
}

function journalDraft(date, raw) {
  if (!date) return false;
  const journal = refreshRecoveryJournalBeforeMutation();
  if (typeof raw === 'string' && raw.trim()) {
    const baseKnown = _inputBaseRawByDate.has(date);
    const sessionBaseKnown = _hydrationState === 'ready';
    journal[date] = {
      raw,
      updatedAt: Date.now(),
      baseKnown,
      ...(baseKnown ? { baseRaw: _inputBaseRawByDate.get(date) } : {}),
      sessionBaseKnown,
      ...(sessionBaseKnown ? { sessionBaseRaw: _durableRawByDate.get(date) || '' } : {}),
    };
  }
  else {
    delete journal[date];
  }
  return writeRecoveryDate(date, journal[date] || null);
}

function clearRecoveryDraft(date, expectedRaw) {
  const journal = refreshRecoveryJournalBeforeMutation();
  if (!journal[date]) return;
  if (expectedRaw !== undefined && journal[date].raw !== expectedRaw) return;
  delete journal[date];
  writeRecoveryDate(date, null);
}

function clearRecoveryJournal() {
  const dates = Object.keys(getRecoveryJournal());
  _recoveryJournal = {};
  try {
    dates.forEach(date => localStorage.removeItem(RECOVERY_PREFIX + date));
    if (Number.isInteger(localStorage.length) && typeof localStorage.key === 'function') {
      const keys = [];
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (key?.startsWith(RECOVERY_PREFIX)) keys.push(key);
      }
      keys.forEach(key => localStorage.removeItem(key));
    }
    localStorage.removeItem(RECOVERY_KEY);
    _journalAvailable = true;
  } catch { _journalAvailable = false; }
}

function recoveryDrafts() {
  return Object.fromEntries(Object.entries(getRecoveryJournal()).map(([date, entry]) => [date, entry.raw]));
}

function recoveryMetadataForDate(date) {
  const journalEntry = getRecoveryJournal()[date];
  if (journalEntry) return { ...journalEntry };
  const baseKnown = _inputBaseRawByDate.has(date);
  const sessionBaseKnown = _hydrationState === 'ready';
  return {
    baseKnown,
    ...(baseKnown ? { baseRaw: _inputBaseRawByDate.get(date) } : {}),
    sessionBaseKnown,
    ...(sessionBaseKnown ? { sessionBaseRaw: _durableRawByDate.get(date) || '' } : {}),
  };
}

function mergeWithoutDataLoss(baseRaw, candidateRaw, recoveryEntry) {
  const base = typeof baseRaw === 'string' ? baseRaw.trim() : '';
  const candidate = typeof candidateRaw === 'string' ? candidateRaw.trim() : '';
  if (!base) return { raw: candidateRaw || '', merged: false };
  if (!candidate || candidate === base) return { raw: baseRaw, merged: false };
  const basedOnCurrent = recoveryEntry?.baseKnown === true && recoveryEntry.baseRaw?.trim() === base;
  if (basedOnCurrent || candidate.startsWith(base + '\n')) return { raw: candidateRaw, merged: false };
  if (('\n' + base + '\n').includes('\n' + candidate + '\n')) return { raw: baseRaw, merged: false };
  return { raw: base + '\n' + candidate, merged: true };
}

function mergeConcurrentWorkoutRaw(currentRaw, candidateRaw, recoveryEntry) {
  const current = String(currentRaw || '').trim();
  const candidate = String(candidateRaw || '').trim();
  const base = recoveryEntry?.baseKnown === true
    ? String(recoveryEntry.baseRaw || '').trim() : null;
  const appendSuffix = raw => {
    if (base === null) return null;
    if (raw === base) return '';
    return raw.startsWith(base + '\n') ? raw.slice(base.length + 1).trim() : null;
  };
  const currentSuffix = appendSuffix(current);
  const candidateSuffix = appendSuffix(candidate);
  if (base !== null && currentSuffix !== null && candidateSuffix !== null) {
    const currentLines = currentSuffix ? currentSuffix.split('\n') : [];
    const candidateLines = candidateSuffix ? candidateSuffix.split('\n') : [];
    let commonCount = 0;
    while (commonCount < currentLines.length && commonCount < candidateLines.length &&
           currentLines[commonCount] === candidateLines[commonCount]) {
      commonCount++;
    }
    const commonSuffix = currentLines.slice(0, commonCount).join('\n');
    const currentTail = currentLines.slice(commonCount).join('\n');
    const candidateTail = candidateLines.slice(commonCount).join('\n');
    const mergedTail = mergeWithoutDataLoss(currentTail, candidateTail, null).raw.trim();
    const mergedSuffix = [commonSuffix, mergedTail].filter(Boolean).join('\n');
    const raw = [base, mergedSuffix].filter(Boolean).join('\n');
    return { raw, merged: raw !== candidate, safeToCommit: true };
  }
  const fallback = mergeWithoutDataLoss(current, candidate, recoveryEntry);
  return { ...fallback, safeToCommit: !fallback.merged };
}

function queueLocalWrite(operation) {
  const run = _localWriteChain.catch(() => {}).then(operation);
  _localWriteChain = run.catch(() => {});
  return run;
}

function replaceSessionsInMemory(sessions) {
  State.sessions = Array.isArray(sessions) ? sessions : [];
  _prCacheVer++;
}

function updateSessionInMemory(date, session) {
  const index = getSessByDate();
  const previous = index.get(date);
  if (previous === session || (!previous && !session)) return;
  if (previous) {
    const pos = State.sessions.indexOf(previous);
    if (session) State.sessions[pos] = session;
    else State.sessions.splice(pos, 1);
  } else {
    const pos = State.sessions.findIndex(item => item.date < date);
    State.sessions.splice(pos < 0 ? State.sessions.length : pos, 0, session);
  }
  if (session) index.set(date, session);
  else index.delete(date);
  _sessByDateVer = ++_prCacheVer;
}

function applyCommittedDay(date, committed) {
  if (committed.sessions) {
    // Solo dopo una scrittura esterna serve riallineare anche le altre date.
    const all = normalizeStoredSessions(committed.sessions);
    replaceSessionsInMemory(all);
    _durableRawByDate.clear();
    for (const item of all) _durableRawByDate.set(item.date, item.raw.trim());
  } else {
    const stored = committed.session;
    if (stored) {
      if (getSessByDate().get(date)?.raw !== stored.raw) updateSessionInMemory(date, normalizeStoredSession(stored));
      _durableRawByDate.set(date, stored.raw.trim());
    } else {
      updateSessionInMemory(date, null);
      _durableRawByDate.delete(date);
    }
  }
  return _durableRawByDate.get(date) || '';
}

function sessionForStorage(session) {
  if (!session) return session;
  const { date, raw, exercises, bodyWeight } = session;
  return { date, raw, exercises, bodyWeight };
}

function hasUserData() {
  return State.sessions.length > 0 ||
    Object.keys(State.pendingDrafts).length > 0 ||
    Object.keys(State.glossary).length > 0 ||
    Object.keys(State.muscleGroups).length > 0 ||
    Object.keys(State.exOpts).length > 0 ||
    !!document.getElementById('logInput')?.value.trim() ||
    Object.keys(getRecoveryJournal()).length > 0;
}

let _datasetBusy = false;
function datasetMutationBlocked() {
  if (!_datasetBusy) return false;
  showToast('Operazione già in corso');
  return true;
}

function setDatasetBusy(busy) {
  _datasetBusy = busy;
  document.getElementById('tab-log')?.setAttribute('aria-busy', String(busy));
  document.querySelectorAll([
    '.fm-item', '#btnDeleteDay',
    '.gl-name', '.mchip', '#glNewAbbr', '#glNewName', '#btnAddGlossary',
    '#ncInput', '.nc-chip', '.nc-done', '.nc-skip',
  ].join(',')).forEach(control => { control.disabled = busy; });
}

function beginDatasetMutation() {
  const hadGlossaryDebounce = _glossaryDebounce !== null;
  const hadMuscleGroupsDebounce = _muscleGroupsDebounce !== null;
  const hadExOptsDebounce = _exOptsDebounce !== null;
  clearTimeout(_exOptsDebounce);
  _exOptsDebounce = null;
  clearTimeout(_previewTimer);
  clearTimeout(_commitTimer);
  clearTimeout(_draftTimer);
  clearTimeout(_glossaryDebounce);
  clearTimeout(_muscleGroupsDebounce);
  _glossaryDebounce = null;
  _muscleGroupsDebounce = null;
  setDatasetBusy(true);
  return {
    revision: _inputRevision,
    revisions: new Map(_inputRevisionByDate),
    date: _activeDate || document.getElementById('logDateInput')?.value || todayStr(),
    raw: document.getElementById('logInput')?.value || '',
    journal: Object.fromEntries(Object.entries(getRecoveryJournal()).map(([date, entry]) => [date, entry.raw])),
    hadGlossaryDebounce,
    hadMuscleGroupsDebounce,
    hadExOptsDebounce,
  };
}

async function resumeAuxiliaryPersistence(operation) {
  const jobs = [];
  if (operation?.hadGlossaryDebounce) jobs.push(persistGlossary());
  if (operation?.hadMuscleGroupsDebounce) jobs.push(persistMuscleGroups());
  if (operation?.hadExOptsDebounce) jobs.push(persistExOpts());
  if (!jobs.length) return true;
  const results = await Promise.all(jobs);
  return results.every(Boolean);
}

function resumePendingWorkoutPersistence() {
  const journal = getRecoveryJournal();
  const dates = new Set([...Object.keys(State.pendingDrafts), ...Object.keys(journal)]);
  const currentDate = _activeDate || document.getElementById('logDateInput')?.value || todayStr();
  const currentRaw = document.getElementById('logInput')?.value || '';
  const durableRaw = _durableRawByDate.get(currentDate) || '';
  if (_logInputDirty || currentRaw.trim() !== durableRaw.trim() ||
      State.pendingDrafts[currentDate] !== undefined || journal[currentDate] !== undefined) {
    dates.add(currentDate);
  }
  dates.forEach(scheduleAutosaveRetry);
}

function collectConcurrentEdits(operation) {
  const currentDate = _activeDate || document.getElementById('logDateInput')?.value || todayStr();
  const journal = getRecoveryJournal();
  const edits = {};
  for (const [date, revision] of _inputRevisionByDate) {
    if (revision === (operation.revisions.get(date) || 0)) continue;
    const raw = date === currentDate
      ? (document.getElementById('logInput')?.value || '')
      : (State.pendingDrafts[date] ?? journal[date]?.raw ?? '');
    edits[date] = { raw, recoveryEntry: journal[date] ? { ...journal[date] } : null };
  }
  return { currentDate, edits };
}

function clearOperationJournal(operation, onlyDate = null) {
  for (const [date, raw] of Object.entries(operation.journal)) {
    if (onlyDate && date !== onlyDate) continue;
    clearRecoveryDraft(date, raw);
  }
}

function reconcileConcurrentEdits(concurrent) {
  let merged = false;
  const draftDates = [];
  for (const [date, edit] of Object.entries(concurrent.edits)) {
    const baseRaw = _durableDraftRawByDate.has(date)
      ? _durableDraftRawByDate.get(date) : (_durableRawByDate.get(date) || '');
    _inputBaseRawByDate.set(date, baseRaw);
    const result = mergeWithoutDataLoss(baseRaw, edit.raw, edit.recoveryEntry);
    merged ||= result.merged;
    if (result.raw.trim() && result.raw.trim() !== baseRaw.trim()) {
      State.pendingDrafts[date] = result.raw;
      draftDates.push(date);
      journalDraft(date, result.raw);
    }
  }

  const dateInput = document.getElementById('logDateInput');
  const date = concurrent.currentDate || todayStr();
  dateInput.value = date;
  _activeDate = date;
  const session = getSessByDate().get(date);
  const draft = State.pendingDrafts[date];
  document.getElementById('logInput').value = draft !== undefined ? draft : (session?.raw || '');
  _inputBaseRawByDate.set(date, _durableDraftRawByDate.has(date)
    ? _durableDraftRawByDate.get(date) : (session?.raw || ''));
  _logInputDirty = draft !== undefined;
  return { merged, draftDates, hasCurrentDraft: draft !== undefined };
}

async function persistConcurrentDrafts(dates, currentDate) {
  let allSaved = true;
  for (const date of dates) {
    if (date === currentDate) continue;
    const raw = State.pendingDrafts[date];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    try {
      const recoveryEntry = recoveryMetadataForDate(date);
      const committed = await queueLocalWrite(() => DB.mutateWorkout(date, undefined, raw, {
        protectDraft: true,
        recoveryEntry,
      }));
      const savedDraft = normalizeStoredDrafts(committed?.drafts || {})[date] || raw;
      State.pendingDrafts[date] = savedDraft;
      _durableDraftRawByDate.set(date, savedDraft);
      _inputBaseRawByDate.set(date, savedDraft);
      clearRecoveryDraft(date, raw);
      if (State.fileHandle && (savedDraft !== undefined || knownDraftAtStart)) queueFsSave();
      if (committed?.draftMerged) showToast('Bozze concorrenti conservate insieme');
    } catch (error) {
      console.error('Concurrent draft save failed', error);
      allSaved = false;
    }
  }
  if (!allSaved) {
    _saveState = 'error';
    renderFileStatus();
  }
  return allSaved;
}

function renderAfterDatasetMutation() {
  renderHero();
  renderHeroStats();
  renderLogPreview();
  renderNeglected();
  renderFileStatus();
  if (State.currentTab === 'scheda') renderScheda();
  if (State.currentTab === 'storico') { renderStorico(); if (_nomiOpen) renderGlossario(); }
  if (State.currentTab === 'trend') renderTrend();
}

let _prCacheVer = 0, _prCache = null, _prCachedVer = -1;
let _sessByDate = null, _sessByDateVer = -1;
function getSessByDate() {
  if (_sessByDateVer !== _prCacheVer) {
    _sessByDate = new Map(State.sessions.map(s => [s.date, s]));
    _sessByDateVer = _prCacheVer;
  }
  return _sessByDate;
}

// Ogni scrittura cattura destinazione e contenuto PRIMA di qualunque attesa.
let _fileWriteChain = Promise.resolve();
let _queuedFileWrite = null;
let _notebookVersion = 0;
function queueFsSave(handle = State.fileHandle) {
  if (!handle) return Promise.resolve(false);
  const content = notebookText();
  if (_queuedFileWrite?.handle === handle && _queuedFileWrite.version === _notebookVersion) {
    _queuedFileWrite.content = content;
    return _queuedFileWrite.done;
  }
  const job = { handle, content, version: _notebookVersion };
  const write = async () => {
    if (_queuedFileWrite === job) _queuedFileWrite = null;
    let stream;
    try {
      stream = await job.handle.createWritable();
      await stream.write(job.content);
      await stream.close();
      return true;
    } catch (error) {
      try { await stream?.abort(); } catch {}
      showToast('Copia su file non riuscita · ' + (job.handle.name || 'file collegato'));
      return false;
    }
  };
  job.done = _fileWriteChain.then(write, write);
  _queuedFileWrite = job;
  _fileWriteChain = job.done;
  return job.done;
}
function getCachedPRs() {
  if (_prCachedVer !== _prCacheVer) {
    _prCache = buildRunningPRs(State.sessions);
    _prCachedVer = _prCacheVer;
  }
  return _prCache;
}

let _previewTimer = null, _draftTimer = null, _commitTimer = null, _searchTimer = null;
const _retryTimers = new Map(), _retryDelays = new Map();
let _activeDate = null;       // data attualmente caricata nella textarea
let _logInputDirty = false;   // true solo dopo un input reale dell'utente sulla data attiva
let _lastSavedAt = null;      // timestamp dell'ultimo autosave riuscito ("salvato · HH:MM")
let _saveState = 'loading';   // loading | dirty | saving | saved | error
function captureCurrentDraftSync() {
  const date = _activeDate || document.getElementById('logDateInput')?.value || todayStr();
  const input = document.getElementById('logInput');
  if (!date || !input) return;
  const raw = input.value;
  _inputRevision++;
  _inputRevisionByDate.set(date, (_inputRevisionByDate.get(date) || 0) + 1);
  _logInputDirty = true;
  if (raw.trim()) State.pendingDrafts[date] = raw;
  else delete State.pendingDrafts[date];
  const journaled = journalDraft(date, raw);
  _saveState = raw.trim() && !journaled ? 'error' : (_datasetBusy ? 'saving' : 'dirty');
  renderFileStatus();
  if (raw.trim() && !journaled && !_journalErrorShown) {
    _journalErrorShown = true;
    showToast('⚠ Modifica non ancora protetta');
  }
}

function clearAutosaveRetry(date) {
  if (!date) return;
  clearTimeout(_retryTimers.get(date));
  _retryTimers.delete(date);
  _retryDelays.delete(date);
}

function isCommittableWorkout(raw) {
  const lines = parseAllLines(String(raw || '').trim());
  const bodyWeights = lines.filter(line => line.type === 'bw');
  const valid = !lines.some(line => line.type === 'invalid') && bodyWeights.length <= 1;
  return {
    valid: valid && (lines.some(line => line.type === 'exercise') || bodyWeights.length === 1),
    lines,
    bodyWeight: bodyWeights[0],
  };
}

async function retryInactiveDate(date) {
  const journal = getRecoveryJournal();
  const raw = State.pendingDrafts[date] ?? journal[date]?.raw;
  if (typeof raw !== 'string' || !raw.trim()) {
    clearAutosaveRetry(date);
    return true;
  }

  const parsed = isCommittableWorkout(raw);
  try {
    let committed;
    if (parsed.valid) {
      const trimmed = raw.trim();
      const nextSession = sessionForStorage({
        date,
        raw: trimmed,
        exercises: parsed.lines.filter(line => line.type === 'exercise'),
        bodyWeight: parsed.bodyWeight ? parsed.bodyWeight.weight : null,
      });
      committed = await queueLocalWrite(() => DB.mutateWorkout(date, nextSession, null, {
        protectConcurrent: true,
        recoveryEntry: recoveryMetadataForDate(date),
      }));
    } else {
      committed = await queueLocalWrite(() => DB.mutateWorkout(date, undefined, raw, {
        protectDraft: true,
        recoveryEntry: recoveryMetadataForDate(date),
      }));
    }
    const savedSessionRaw = parsed.valid ? applyCommittedDay(date, committed) : _durableRawByDate.get(date);
    const committedDrafts = normalizeStoredDrafts(committed.drafts);
    const savedDraftRaw = committedDrafts[date];
    if (savedDraftRaw !== undefined) {
      State.pendingDrafts[date] = savedDraftRaw;
      _durableDraftRawByDate.set(date, savedDraftRaw);
      _inputBaseRawByDate.set(date, savedDraftRaw);
    } else {
      if (parsed.valid && State.pendingDrafts[date] === raw) delete State.pendingDrafts[date];
      _durableDraftRawByDate.delete(date);
      _inputBaseRawByDate.set(date, savedSessionRaw);
    }
    clearRecoveryDraft(date, raw);
    clearAutosaveRetry(date);
    if (State.fileHandle) queueFsSave();
    if (committed?.merged) {
      showToast(committed.conflicted
        ? 'Modifiche concorrenti conservate in bozza'
        : 'Modifiche concorrenti unite senza perdere dati');
    }
    return true;
  } catch (error) {
    console.error('Background autosave retry failed', error);
    _saveState = 'error';
    renderFileStatus();
    return false;
  }
}

function scheduleAutosaveRetry(date) {
  if (!date) return;
  clearTimeout(_retryTimers.get(date));
  const delay = _retryDelays.get(date) || 2500;
  const timer = setTimeout(async () => {
    _retryTimers.delete(date);
    if (_hydrationState !== 'ready' || _datasetBusy) {
      scheduleAutosaveRetry(date);
      return;
    }

    let saved = false;
    if (_activeDate === date) {
      const raw = document.getElementById('logInput').value;
      const parsed = isCommittableWorkout(raw);
      saved = await autosaveCommit();
      if (!saved) {
        const stashed = await stashCurrentDraft();
        // Una bozza non valida ha raggiunto il suo stato durevole; un
        // allenamento valido continua invece a ritentare il commit completo.
        if (stashed && !parsed.valid) {
          clearAutosaveRetry(date);
          return;
        }
      }
    } else {
      saved = await retryInactiveDate(date);
    }
    if (saved) clearAutosaveRetry(date);
    else if (!_retryTimers.has(date)) scheduleAutosaveRetry(date);
  }, delay);
  _retryTimers.set(date, timer);
  _retryDelays.set(date, Math.min(delay * 2, 30000));
}

function schedulePreviewAndDraft() {
  clearTimeout(_previewTimer);
  clearTimeout(_draftTimer);
  clearTimeout(_commitTimer);
  _previewTimer = setTimeout(() => { renderLogPreview(); renderHeroStats(); }, 180);
  _commitTimer  = setTimeout(autosaveCommit, 900);
  _draftTimer   = setTimeout(stashCurrentDraft, 2000);
}

function editorAlreadyStored(date, raw) {
  if (_retryDelays.has(date)) return false;
  const draft = _durableDraftRawByDate.get(date);
  if (draft !== undefined && raw === draft.trim() && State.pendingDrafts[date]?.trim() === raw) {
    return !getRecoveryJournal()[date];
  }
  return !_logInputDirty && State.pendingDrafts[date] === undefined && raw === (_durableRawByDate.get(date) || '');
}

// Autosave: la sessione è il report. Ogni testo che produce almeno un
// esercizio o un BW viene consolidato senza bottoni. Il testo che non parsa
// (riga a metà, solo commenti) resta bozza e non tocca mai i dati salvati.
// Lo svuotamento NON elimina: l'eliminazione è solo esplicita (bottone).
async function autosaveCommit() {
  clearTimeout(_commitTimer);
  if (!_activeDate) return false;
  const date = _activeDate;
  const raw = document.getElementById('logInput').value.trim();
  if (editorAlreadyStored(date, raw)) return true;
  const revision = _inputRevisionByDate.get(date);
  const journaled = journalDraft(date, raw);
  if (_datasetBusy) {
    if (raw) State.pendingDrafts[date] = raw;
    return false;
  }
  const allLines = parseAllLines(raw);
  const exercises = allLines.filter(l => l.type === 'exercise');
  const bwLines = allLines.filter(l => l.type === 'bw');
  const bwLine = bwLines[0];
  if (allLines.some(line => line.type === 'invalid') || bwLines.length > 1) return false;
  if (!exercises.length && !bwLine) return false;

  // Prima del caricamento completo non si deve scrivere sul diario:
  // State potrebbe essere vuoto/obsoleto. Il journal sincrono conserva il raw
  // e il commit verrà ritentato appena l'idratazione termina.
  if (_hydrationState !== 'ready') {
    State.pendingDrafts[date] = raw;
    _saveState = raw && !journaled ? 'error' : 'dirty';
    renderFileStatus();
    return false;
  }

  const session = getSessByDate().get(date);
  if (session && session.raw === raw && _durableRawByDate.get(date) === raw) {
    const needsDraftCleanup = State.pendingDrafts[date] !== undefined || getRecoveryJournal()[date] !== undefined;
    try {
      let cleanup = null;
      if (needsDraftCleanup) {
        const expectedDraftRaw = _durableDraftRawByDate.has(date)
          ? _durableDraftRawByDate.get(date) : '';
        cleanup = await queueLocalWrite(() => DB.mutateWorkout(date, undefined, null, {
          expectedDraftRaw,
        }));
      }
      const currentRaw = _activeDate === date ? document.getElementById('logInput').value.trim() : null;
      const preservedDraft = cleanup
        ? normalizeStoredDrafts(cleanup.drafts || {})[date]
        : undefined;
      if (preservedDraft !== undefined) {
        _durableDraftRawByDate.set(date, preservedDraft);
        _inputBaseRawByDate.set(date, preservedDraft);
        clearRecoveryDraft(date, raw);
        if (currentRaw === raw) {
          State.pendingDrafts[date] = preservedDraft;
          document.getElementById('logInput').value = preservedDraft;
          _logInputDirty = true;
        } else if (_activeDate !== date) {
          State.pendingDrafts[date] = preservedDraft;
        }
        _saveState = 'dirty';
        clearAutosaveRetry(date);
        renderFileStatus();
        try { renderLogPreview(); } catch (renderError) {
          console.error('Draft-preserve render failed', renderError);
        }
        return true;
      }
      if (State.pendingDrafts[date]?.trim() === raw) delete State.pendingDrafts[date];
      clearRecoveryDraft(date, raw);
      _inputBaseRawByDate.set(date, raw);
      _durableDraftRawByDate.delete(date);
      if (currentRaw === raw) _logInputDirty = false;
      _saveState = currentRaw === raw ? 'saved' : 'dirty';
      clearAutosaveRetry(date);
      renderFileStatus();
      return true;
    } catch (error) {
      _saveState = 'error';
      renderFileStatus();
      scheduleAutosaveRetry(date);
      return false;
    }
  }

  const nextSession = { date, raw, exercises, bodyWeight: bwLine ? bwLine.weight : null, lines: allLines };
  updateSessionInMemory(date, nextSession);
  State.pendingDrafts[date] = raw;
  _saveState = 'saving';
  renderFileStatus();
  const recoveryEntry = recoveryMetadataForDate(date);
  try {
    const committed = await queueLocalWrite(() => DB.mutateWorkout(
      date,
      sessionForStorage(nextSession),
      null,
      { protectConcurrent: true, recoveryEntry },
    ));
    const savedSessionRaw = applyCommittedDay(date, committed);
    const committedDrafts = normalizeStoredDrafts(committed.drafts);
    const savedDraftRaw = committedDrafts[date];
    const currentRaw = _activeDate === date ? document.getElementById('logInput').value.trim() : null;
    clearRecoveryDraft(date, raw);
    if (savedDraftRaw !== undefined) {
      _durableDraftRawByDate.set(date, savedDraftRaw);
      _inputBaseRawByDate.set(date, savedDraftRaw);
      if (_activeDate !== date) {
        State.pendingDrafts[date] = savedDraftRaw;
      } else if (currentRaw === raw) {
        State.pendingDrafts[date] = savedDraftRaw;
        document.getElementById('logInput').value = savedDraftRaw;
      } else {
        const latestRaw = document.getElementById('logInput').value;
        const latestEntry = getRecoveryJournal()[date];
        const mergedDraft = mergeWithoutDataLoss(savedDraftRaw, latestRaw, latestEntry).raw;
        State.pendingDrafts[date] = mergedDraft;
        journalDraft(date, mergedDraft);
      }
      if (_activeDate === date) _logInputDirty = true;
    } else {
      _durableDraftRawByDate.delete(date);
      _inputBaseRawByDate.set(date, savedSessionRaw);
      if (State.pendingDrafts[date]?.trim() === raw) delete State.pendingDrafts[date];
      if (currentRaw === raw) {
        if (savedSessionRaw && savedSessionRaw.trim() !== raw) {
          document.getElementById('logInput').value = savedSessionRaw;
        }
        _logInputDirty = false;
      }
    }
    _lastSavedAt = new Date();
    _saveState = savedDraftRaw === undefined && currentRaw === raw ? 'saved' : 'dirty';
    _persistErrorShown = false;
    _journalErrorShown = false;
    clearAutosaveRetry(date);
    renderFileStatus();
    if (committed?.merged) {
      showToast(committed.conflicted
        ? 'Modifiche concorrenti conservate in bozza'
        : 'Modifiche concorrenti unite senza perdere dati');
    }
    // Un errore puramente visivo non deve trasformare una transazione già
    // completata in un falso errore di salvataggio.
    try {
      renderLogPreview();
      renderHeroStats();
      renderNeglected();
    } catch (renderError) {
      console.error('Post-save render failed', renderError);
    }
    if (State.fileHandle) queueFsSave();
    return true;
  } catch (error) {
    // Lo State ottimistico non è prova di durata: il journal resta presente e
    // il confronto con _durableRawByDate consentirà un vero retry.
    if (revision === _inputRevisionByDate.get(date)) {
      State.pendingDrafts[date] = raw;
      if (!journaled && !getRecoveryJournal()[date]) journalDraft(date, raw);
    }
    _saveState = 'error';
    renderFileStatus();
    if (!_persistErrorShown) {
      _persistErrorShown = true;
      showToast('⚠ Allenamento non salvato — riprovo automaticamente');
    }
    scheduleAutosaveRetry(date);
    return false;
  }
}

// Allinea pendingDrafts alla textarea e persiste l'intera mappa su IDB.
// La bozza esiste solo se non vuota e diversa dalla sessione salvata; lo
// svuotamento cancella la bozza solo se è stato l'utente a farlo (dirty).
function stashCurrentDraft() {
  clearTimeout(_draftTimer);
  if (!_activeDate) return Promise.resolve();
  const date = _activeDate;
  const raw = document.getElementById('logInput').value;
  const trimmed = raw.trim();
  if (editorAlreadyStored(date, trimmed)) return Promise.resolve(true);
  journalDraft(date, raw);
  const recoveryEntry = recoveryMetadataForDate(date);
  const durableRaw = _durableRawByDate.get(date);
  const knownDraftAtStart = _durableDraftRawByDate.has(date)
    ? _durableDraftRawByDate.get(date) : '';
  if (trimmed && durableRaw !== trimmed) {
    State.pendingDrafts[date] = raw;
  } else if (_logInputDirty || durableRaw === trimmed) {
    delete State.pendingDrafts[date];
  }
  if (_datasetBusy) return Promise.resolve(false);
  if (_hydrationState !== 'ready') return Promise.resolve(false);
  let draftCommitted = null;
  return queueLocalWrite(() => {
    // Calcolato quando arriva il nostro turno nella coda: un autosave appena
    // concluso potrebbe avere gia' reso questa bozza identica alla sessione.
    draftCommitted = trimmed && _durableRawByDate.get(date) !== trimmed ? raw : null;
    if (draftCommitted === null) {
      return DB.mutateWorkout(date, undefined, null, { expectedDraftRaw: knownDraftAtStart });
    }
    return DB.mutateWorkout(date, undefined, draftCommitted, {
      protectDraft: true,
      recoveryEntry,
    });
  })
    .then(committed => {
      const committedDrafts = normalizeStoredDrafts(committed.drafts);
      const savedDraft = committedDrafts[date];
      const stillShowingRaw = _activeDate === date &&
        document.getElementById('logInput').value === raw;
      if (savedDraft !== undefined) {
        _durableDraftRawByDate.set(date, savedDraft);
        _inputBaseRawByDate.set(date, savedDraft);
        if (State.pendingDrafts[date] === raw || stillShowingRaw) {
          State.pendingDrafts[date] = savedDraft;
        }
        if (stillShowingRaw && savedDraft !== raw) {
          document.getElementById('logInput').value = savedDraft;
          _logInputDirty = true;
        }
        if (committed?.draftMerged || committed?.draftPreserved) {
          _saveState = 'dirty';
          renderFileStatus();
        }
      } else {
        if (State.pendingDrafts[date]?.trim() === trimmed) delete State.pendingDrafts[date];
        _durableDraftRawByDate.delete(date);
        _inputBaseRawByDate.set(date, _durableRawByDate.get(date) || '');
      }
      clearRecoveryDraft(date, raw);
      if (State.fileHandle && (savedDraft !== undefined || knownDraftAtStart)) queueFsSave();
      if (committed?.draftMerged) showToast('Bozze concorrenti conservate insieme');
      return true;
    })
    .catch(() => {
      _saveState = 'error';
      renderFileStatus();
      scheduleAutosaveRetry(date);
      return false;
    });
}

/* ───────────────────────────────────────────────────────────────────
   3. Parser
   ─────────────────────────────────────────────────────────────────── */
function escapeHTML(str) {
  if (!str) return '';
  return String(str).replace(/[&<>'"]/g,
    t => ({ '&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;' }[t]));
}

function parseWorkoutLine(line, exOpts = State.exOpts) {
  line = line.trim();
  if (!line || line.startsWith('#') || line.startsWith('//')) return null;
  if (/^BW\s+/i.test(line)) return null;
  line = line.replace(/\s*\/\/.*$/, '').trim();
  if (!line) return null;

  const abbrMatch = line.match(/^([A-Za-z]{1,6})\s+(.+)$/);
  if (!abbrMatch) return null;
  const abbr = abbrMatch[1].toUpperCase();
  let rest = abbrMatch[2].trim();

  // Marcatori: 'w' = riscaldamento forzato, '!' = ultimo set del blocco a
  // cedimento, '!!' = tutti. Il '!' scritto dopo il peso globale (BP 3x10 @60!)
  // appartiene all'ultimo set della riga.
  let globalWeight = null, globalBang = null;
  const inv = isInv(abbr, exOpts);
  const trailingW = rest.match(/^(.*?)\s*@\s*(\d+(?:[.,]\d+)?)\s*k?g?\s*(!{1,2})?\s*$/i);
  // "@peso" in fondo vale per tutti i segmenti (BP 10 + 8 @60). Negli esercizi
  // scritti come serie@ripetizioni no: "CR 15 + 1@12" sono 15 e 12 ripetizioni.
  if (trailingW && !/rip\s*$/i.test(trailingW[1]) && !trailingW[1].includes('@') && !(inv && trailingW[1].includes('+'))) {
    rest = trailingW[1].trim();
    globalWeight = parseFloat(trailingW[2].replace(',', '.'));
    globalBang = trailingW[3] || null;
  }

  const parts = rest.split(/\s*\+\s*/);
  // Una riga e' atomica: se anche un solo segmento e' incompleto o invalido,
  // non salviamo silenziosamente soltanto la parte che precede l'errore.
  if (parts.some(p => !p.trim())) return null;
  const segments = parts.map(p => {
    p = p.trim();
    // Forma esplicita prodotta quando peso globale o notazione inversa
    // renderebbero ambigua la rilettura di una serie mista o zavorrata.
    const literal = p.match(/^(?:(\d+)[xX×])?(\d+)rip\s*@\s*(\d+(?:[.,]\d+)?)(?:\s*kg)?\s*(w)?\s*(!{1,2})?$/i);
    if (literal) return { count: +(literal[1] || 1), reps: +literal[2], weight: Number(literal[3].replace(',', '.')),
      warm: !!literal[4], bang: literal[5] || null };
    const m = p.match(/^(\d+)[xX×](\d+)(?:\s*@\s*(\d+(?:[.,]\d+)?)\s*k?g?)?\s*(w)?\s*(!{1,2})?$/i);
    if (m) {
      return { count: +m[1], reps: +m[2], weight: m[3] ? parseFloat(m[3].replace(',','.')) : globalWeight,
               warm: !!m[4], bang: m[5] || null };
    }
    const m2 = p.match(/^(\d+)\s*(w)?\s*(!{1,2})?$/i);
    if (m2) return { count: 1, reps: +m2[1], weight: globalWeight, warm: !!m2[2], bang: m2[3] || null };
    const m3 = p.match(/^(\d+)\s*@\s*(\d+(?:[.,]\d+)?)\s*k?g?\s*(w)?\s*(!{1,2})?$/i);
    if (m3) return { count: 1, reps: +m3[1], weight: parseFloat(m3[2].replace(',','.')),
                     warm: !!m3[3], bang: m3[4] || null };
    return null;
  });

  if (!segments.length || segments.some(segment => !segment)) return null;
  if (globalWeight !== null && (!Number.isFinite(globalWeight) || globalWeight <= 0)) return null;
  if (segments.some(segment =>
    !Number.isInteger(segment.count) || segment.count <= 0 ||
    !Number.isInteger(segment.reps) || segment.reps <= 0 ||
    (segment.weight !== null && (!Number.isFinite(segment.weight) || segment.weight <= 0)))) return null;

  if (globalBang) segments[segments.length - 1].bang = globalBang;

  // Notazione serie@ripetizioni (CR 1@12 = una serie da 12 a corpo libero):
  // dopo @ ci sono le ripetizioni, prima il carico; "1" prima di @ vuol dire
  // solo corpo. Vale segmento per segmento: CR 15 (senza @) resta com'è.
  if (inv) segments.forEach((sg, i) => {
    if (/rip\s*@/i.test(parts[i])) return;
    if (sg.weight == null || !Number.isInteger(sg.weight) || sg.weight < 1) return;
    const prima = sg.reps; sg.reps = sg.weight; sg.weight = prima === 1 ? null : prima;
  });

  const weights = segments.map(s => s.weight || 0).filter(w => w > 0);
  const peakWeight = weights.length ? Math.max(...weights) : null;
  const volume = segments.reduce((a, s) => a + (s.weight||0)*s.count*s.reps, 0);
  const uniqueW = [...new Set(segments.map(s => s.weight))];
  const isMultiWeight = uniqueW.length > 1;
  const estimated1RM = segments.reduce((best, s) => {
    if (!s.weight || s.reps < 1) return best;
    // per le singole l'1RM stimato è il peso alzato: escluderle toglieva
    // dal grafico 1RM proprio i giorni di massimale
    const e = s.reps === 1 ? Math.round(s.weight) : Math.round(s.weight * (1 + s.reps/30));
    return e > best ? e : best;
  }, 0) || null;

  let pattern = null;
  if (isMultiWeight && segments.every(s => s.weight)) {
    const ws = segments.map(s => s.weight||0);
    const pi = ws.indexOf(Math.max(...ws));
    if (ws.every((w,i) => i===0||w<=ws[i-1])) pattern = 'drop';
    else if (pi>0 && pi<ws.length-1) pattern = 'diamond';
    else pattern = 'mix';
  }

  return { abbr, segments, peakWeight, volume: Math.round(volume)||null, estimated1RM, isMultiWeight, pattern,
           hasBang: segments.some(sg => !!sg.bang), inv };
}

function parseAllLines(text, exOpts = State.exOpts) {
  return text.split('\n').map(rawLine => {
    const line = rawLine.trim();
    if (!line) return null;
    // '#' è riservato agli header del file: segnalarlo (una riga '# data' nel
    // testo spaccherebbe la sessione al re-import), non ignorarlo in silenzio
    if (line.startsWith('#')) return { type:'invalid', text:line };
    if (line.startsWith('//')) return { type:'comment', text:line.slice(2).trim() };
    const inlineMatch = line.match(/^(.*?)\s*\/\/(.*)$/);
    const cleanLine = inlineMatch ? inlineMatch[1].trim() : line;
    const inlineComment = inlineMatch ? inlineMatch[2].trim() : null;
    const bwMatch = cleanLine.match(/^BW\s+(\d+(?:[.,]\d+)?)\s*k?g?\s*$/i);
    if (bwMatch) {
      const weight = parseFloat(bwMatch[1].replace(',','.'));
      return weight > 0 ? { type:'bw', weight } : { type:'invalid', text:line };
    }
    const ex = parseWorkoutLine(cleanLine, exOpts);
    if (ex) {
      if (inlineComment) ex.comment = inlineComment;
      return { type:'exercise', ...ex };
    }
    return { type:'invalid', text:line };
  }).filter(Boolean);
}

function buildRunningPRs(sessions) {
  const sorted = [...sessions].sort((a,b) => a.date.localeCompare(b.date));
  const map = new Map();
  const running = {};
  for (const s of sorted) {
    map.set(s.date, {...running});
    for (const ex of s.exercises) {
      if (ex.peakWeight && ex.peakWeight > (running[ex.abbr]||0)) running[ex.abbr] = ex.peakWeight;
    }
  }
  map.latest = {...running};
  return map;
}

// Una sessione puo' contenere la stessa sigla su piu' righe. Per i grafici
// sono una sola osservazione giornaliera: picco/1RM prendono il massimo,
// mentre il volume somma tutte le righe.
function aggregateSessionExercise(session, abbr) {
  const matches = (session?.exercises || []).filter(exercise => exercise.abbr === abbr);
  if (!matches.length) return null;
  const segments = matches.flatMap(exercise => exercise.segments || []);
  const peaks = matches.map(exercise => exercise.peakWeight).filter(value => Number.isFinite(value) && value > 0);
  const estimates = matches.map(exercise => exercise.estimated1RM).filter(value => Number.isFinite(value) && value > 0);
  const volume = matches.reduce((sum, exercise) => sum + (Number.isFinite(exercise.volume) ? exercise.volume : 0), 0);
  return {
    abbr,
    segments,
    peakWeight: peaks.length ? Math.max(...peaks) : null,
    volume: volume > 0 ? volume : null,
    estimated1RM: estimates.length ? Math.max(...estimates) : null,
  };
}

/* ───────────────────────────────────────────────────────────────────
   3a. Opzioni per esercizio
   inv:  l'esercizio è scritto come "1@12" = una serie da 12 ripetizioni;
         dopo @ ci sono le ripetizioni. Rilevato una volta dallo storico, poi
         resta un'opzione esplicita finché non la cambi in Nomi.
   tara: chili che fanno parte del carico ma non sono nel numero segnato
         (corpo, bilanciere, slitta). Serve a confrontare set a carichi
         diversi: 5 kg contro 10 kg di zavorra non sono "metà carico".
   Le opzioni cambiano il significato delle righe, mai il testo delle sedute.
   ─────────────────────────────────────────────────────────────────── */
function isInv(abbr, exOpts = State.exOpts) { const o = exOpts && exOpts[abbr]; return !!(o && o.inv === true); }
function taraDi(abbr) { const o = State.exOpts[abbr]; return o && +o.tara > 0 ? +o.tara : 0; }
function setExOpt(abbr, key, val) {
  const o = State.exOpts[abbr] || (State.exOpts[abbr] = {});
  if (key === 'tara') {
    // tolta a mano dove il nome ne suggerirebbe una: resta "tara 0", così non torna da sola
    if (+val > 0) o.tara = +val; else if (suggTara(abbr)) o.tara = 0; else delete o.tara;
  }
  else if (val === undefined || val === null || val === '') delete o[key];
  else o[key] = val;
  if (!Object.keys(o).length) delete State.exOpts[abbr];
}
function exOptsToStr(o) {
  const out = [];
  if (o && typeof o.inv === 'boolean') out.push(o.inv ? 'inv' : 'noinv');
  if (o && typeof o.tara === 'number' && o.tara >= 0) out.push('tara ' + String(Math.round(o.tara * 10) / 10));
  return out.join(', ');
}
function parseExOpts(str) {
  const o = {}, t = String(str || '').toLowerCase();
  if (/\bnoinv\b/.test(t)) o.inv = false; else if (/\binv\b/.test(t)) o.inv = true;
  const m = t.match(/\btara\s+(\d+(?:[.,]\d+)?)/);
  if (m) { const v = parseFloat(m[1].replace(',', '.')); if (v >= 0) o.tara = v; }
  return o;
}

// Almeno due righe con @ e in quasi tutte ogni segmento ha "1" prima di @
// (CR 1@12 + 1@15, DH 2x1@30): è la notazione serie@ripetizioni, non una serie
// di singole. Le righe senza @ (CR 3x15) non dicono nulla e non contano.
function computeAutoInv(sessions) {
  const tot = {}, ones = {};
  const SEG = /^(?:\d+[xX×])?1\s*@\s*\d+\s*k?g?\s*w?\s*!{0,2}$/i;
  for (const sess of (sessions || [])) String(sess.raw || '').split('\n').forEach(line => {
    line = line.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) return;
    line = line.replace(/\s*\/\/.*$/, '').trim();
    const m = line.match(/^([A-Za-z]{1,6})\s+(.+)$/);
    if (!m || /^BW$/i.test(m[1]) || m[2].indexOf('@') < 0) return;
    const abbr = m[1].toUpperCase();
    tot[abbr] = (tot[abbr] || 0) + 1;
    if (m[2].split(/\s*\+\s*/).every(p => SEG.test(p.trim()))) ones[abbr] = (ones[abbr] || 0) + 1;
  });
  return Object.keys(ones).filter(a => ones[a] >= 2 && ones[a] / tot[a] >= 0.8).sort();
}

// Tara suggerita dal nome, per gli esercizi in cui il corpo è il grosso del carico
function suggTara(abbr) {
  const nome = (State.glossary[abbr] || '').toLowerCase();
  if (!nome) return null;
  const conBw = State.sessions.find(s => s.bodyWeight);      // sessioni ordinate dalla più recente
  const bw = conBw ? conBw.bodyWeight : null;
  const r5 = v => Math.round(v / 5) * 5;
  if (/hyperext|iperest|back\s*ext|lombar/.test(nome)) return r5(bw ? bw * 0.55 : 40);
  if (/trazion|pull\s*-?\s*up|chin\s*-?\s*up|\bdips?\b|parallele/.test(nome)) return r5(bw || 70);
  return null;
}

// La notazione cambia il significato delle righe già scritte: le sedute con
// quelle sigle si rileggono dal testo. Con righe che il parser attuale rifiuta
// (dati legacy) si lascia la cache com'è, per non perderle dal conto.
function reparseNotation(abbrs) {
  const set = new Set(abbrs);
  if (!set.size) return false;
  let changed = false;
  State.sessions.forEach(s => {
    if (!(s.exercises || []).some(e => set.has(e.abbr)) || typeof s.raw !== 'string') return;
    const lines = parseAllLines(s.raw);
    if (lines.some(l => l.type === 'invalid')) return;
    s.lines = lines;
    s.exercises = lines.filter(l => l.type === 'exercise');
    changed = true;
  });
  if (changed) _prCacheVer++;
  return changed;
}

// Rilevazione una tantum: diventa un'opzione esplicita, così le righe scritte
// dopo non possono cambiare il significato di quelle vecchie. Restituisce cosa
// ha deciso, da dire all'utente.
function detectExOpts() {
  const inv = computeAutoInv(State.sessions)
    .filter(a => !(State.exOpts[a] && typeof State.exOpts[a].inv === 'boolean'));
  inv.forEach(a => setExOpt(a, 'inv', true));
  reparseNotation(inv);
  const msgs = [];
  if (inv.length) msgs.push(inv.join(', ') + ': «1@12» letto come una serie da 12');
  Object.keys(State.glossary).sort().forEach(a => {
    const o = State.exOpts[a];
    if (o && typeof o.tara === 'number') return;
    const t = suggTara(a);
    if (t) { (State.exOpts[a] || (State.exOpts[a] = {})).tara = t; msgs.push(a + ': conto anche ' + t + ' kg di tara (il corpo)'); }
  });
  return msgs;
}
function applyExOptsDetection() {
  const msgs = detectExOpts();
  if (!msgs.length) return false;
  persistExOpts();
  showToast(msgs.join(' · ') + ' · si cambia in Nomi', 8000);
  return true;
}


/* ───────────────────────────────────────────────────────────────────
   3b. Muscoli e conteggio frazionario
   ─────────────────────────────────────────────────────────────────── */
const MUSCOLI = ['petto','dorsali','trapezi','delt-ant','delt-lat','delt-post','bicipiti',
                 'tricipiti','quadricipiti','femorali','glutei','polpacci','addome'];
// Vocabolario di MISURA: l'assegnazione resta sui 13 muscoli, ma volume e
// obiettivi si leggono per gruppo — i tre capi della spalla contano insieme,
// femorali e glutei insieme (quadricipiti a parte: la barra unica "gambe"
// nasconderebbe lo squilibrio quad/posteriore). Dentro un gruppo ogni set
// fisico vale al massimo 1: OHP = delt-ant 1 + delt-lat ½ resta UN set di
// spalle, non 1½. Gli obiettivi settimanali sono per gruppo, qui.
const GRUPPI_SFA = [
  { id:'petto',        label:'Petto',           membri:['petto'],                           obiettivo:[8,12] },
  { id:'schiena',      label:'Schiena',         membri:['dorsali','trapezi'],               obiettivo:[10,14] },
  { id:'spalle',       label:'Spalle',          membri:['delt-ant','delt-lat','delt-post'], obiettivo:[8,12] },
  { id:'bicipiti',     label:'Bicipiti',        membri:['bicipiti'],                        obiettivo:[6,10] },
  { id:'tricipiti',    label:'Tricipiti',       membri:['tricipiti'],                       obiettivo:[6,10] },
  { id:'quadricipiti', label:'Quadricipiti',    membri:['quadricipiti'],                    obiettivo:[8,12] },
  { id:'posteriore',   label:'Fem.+glutei',     membri:['femorali','glutei'],               obiettivo:[8,12] },
  { id:'polpacci',     label:'Polpacci',        membri:['polpacci'],                        obiettivo:[6,10] },
  { id:'addome',       label:'Addome',          membri:['addome'],                          obiettivo:[6,10] },
];
const MEMBRO_GRUPPO = {};
GRUPPI_SFA.forEach(g => g.membri.forEach(m => { MEMBRO_GRUPPO[m] = g.id; }));
// Muscoli fuori vocabolario (vecchi "gambe", "braccia"): gruppo singleton,
// così lo storico legacy resta leggibile finché non viene rimappato in Nomi.
const gruppoDiMuscolo = m => MEMBRO_GRUPPO[m] || ('x:' + m);
function gruppoInfo(gid) {
  const g = GRUPPI_SFA.find(x => x.id === gid);
  if (g) return { label: g.label, obiettivo: g.obiettivo };
  return { label: gid.startsWith('x:') ? gid.slice(2) : gid, obiettivo: [8, 12] };
}

// Mappature suggerite: 1 = muscolo che limita la serie, 0,5 = contributo significativo.
// L'ordine conta: le regole specifiche precedono le generiche (braccia tese prima
// di pulldown, Scott e panca stretta prima di panca, iperestensioni prima di
// estensioni, calf prima di pressa, stacco rumeno prima di stacco, leg curl prima
// di curl). Le sigle del diario (\bbp\b, \blm\b, \btbr\b…) sono riconosciute anche
// da sole: suggerisci() concatena nome e sigla prima del match. Niente \bal\b o
// \bps\b: troppo facili da incrociare per sbaglio, le loro mappe vivono nel file.
const SUGGERIMENTI = [
  [/braccia\s*tese|straight\s*arm|\bpdb\b/,                 {dorsali:1}],
  [/lat\s*machine|pull\s*down|pulldown|trazion|\blat\b|\blm\b|\btrz\b/, {dorsali:1, bicipiti:.5}],
  [/rematore|pulley|\brow\b|pull\s*up|\bt\s*-?\s*bar|\btbr\b|\bpul\b/, {dorsali:1, bicipiti:.5, 'delt-post':.5, trapezi:.5}],
  [/croci|pectoral|butterfly|peck|\bcc\b/,                  {petto:1}],
  [/scott|preacher/,                                        {bicipiti:1}],
  [/panca\s*stretta|presa\s*stretta|close\s*grip|\bpst\b/,  {tricipiti:1, petto:.5, 'delt-ant':.5}],
  [/chest\s*press|panca|bench|distension|\bbp\b|\bpim\b|\bchp\b/, {petto:1, tricipiti:.5, 'delt-ant':.5}],
  [/alzate\s*lateral|lateral\s*raise|\balc\b/,              {'delt-lat':1}],
  [/alzate\s*poster|rear\s*delt|reverse\s*fly|face\s*pull|\balp\b/, {'delt-post':1}],
  [/military|shoulder\s*press|lento|overhead|\bohp\b/,      {'delt-ant':1, tricipiti:.5, 'delt-lat':.5}],
  [/iperestension|hyperextension|back\s*extension/,         {glutei:.5, femorali:.5}],
  [/leg\s*extension|estensioni|\blge\b/,                    {quadricipiti:1}],
  [/leg\s*curl|femoral|hamstring|\blcs\b/,                  {femorali:1}],
  [/calf|polpacc|\bpolp\b|\bcls\b|\bclp\b/,                 {polpacci:1}],
  [/squat|pressa|leg\s*press|affond|lunge|hack|\bsq\b|\blp\b|\bbss\b|\bhck\b/, {quadricipiti:1, glutei:.5}],
  [/stacco\s*rumeno|romanian|\brdl\b|hip\s*thrust|ponte|good\s*morning|\bhpt\b|\bgdm\b/, {glutei:1, femorali:1}],
  [/stacco|deadlift|\bstc\b/,                               {glutei:1, femorali:1, dorsali:.5, trapezi:.5, quadricipiti:.5}],
  [/\bdips?\b|parallele/,                                   {tricipiti:1, petto:.5}],
  [/push\s*down|pushdown|french|tricip|\bfp\b/,             {tricipiti:1}],
  [/curl|\bbc\b|\bcri\b|\bham\b/,                           {bicipiti:1}],
  [/crunch|plank|addom|\babs\b|ginocchia\s*al\s*petto|leg\s*raise|knee\s*raise|ruota|\bcr\b|\bgin\b|\brtl\b/, {addome:1}],
  [/scrollate|shrug|\bscr\b/,                               {trapezi:1}]
];
function suggerisciPerNome(nome) {
  const n = String(nome || '').toLowerCase();
  if (!n.trim()) return null;
  for (const [re, map] of SUGGERIMENTI) if (re.test(n)) return map;
  return null;
}
function suggerisci(abbr) {
  if (!(State.glossary[abbr] || '').trim()) return null;
  return suggerisciPerNome((State.glossary[abbr] || '') + ' ' + abbr);
}

// "petto, tricipiti .5, delt-ant .5"  →  {petto:1, tricipiti:0.5, 'delt-ant':0.5}
function parseMuscleMap(str) {
  const out = {};
  // La virgola separa la lista ma può anche essere il separatore decimale
  // ("tricipiti 0,5"): un frammento tutto numerico appartiene al precedente.
  const parts = [];
  String(str || '').split(',').forEach(raw => {
    const t = raw.trim(); if (!t) return;
    if (/^\d+$/.test(t) && parts.length) parts[parts.length - 1] += '.' + t;
    else parts.push(t);
  });
  parts.forEach(part => {
    const t = part.trim(); if (!t) return;
    const m = t.match(/^(.+?)(?:\s+(\d*[.,]?\d+))?$/); if (!m) return;
    const nome = m[1].trim().toLowerCase(); if (!nome) return;
    let peso = m[2] !== undefined ? parseFloat(m[2].replace(',', '.')) : 1;
    if (!(peso > 0)) peso = 1;
    out[nome] = Math.min(1, peso);
  });
  return out;
}
// I chip offrono 1 e ½, ma il formato file accetta qualunque peso in (0,1]:
// "### DL = glutei, dorsali .33" è valido e va mostrato per quello che è.
function fmtPeso(v) {
  if (v === 1) return '';
  if (v === 0.5) return '½';
  if (v === 0.25) return '¼';
  if (v === 0.75) return '¾';
  if (Math.abs(v - 1 / 3) < 0.021) return '⅓';
  if (Math.abs(v - 2 / 3) < 0.021) return '⅔';
  return String(Math.round(v * 100) / 100).replace('0.', ',');
}
function muscleMapLabel(map) {
  return Object.entries(map || {}).filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v]) => v === 1 ? k : k + ' ' + fmtPeso(v)).join(', ');
}
function muscleMapToStr(map) {
  return Object.entries(map || {}).filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v]) => v === 1 ? k : k + ' ' + String(v).replace(/^0/, '')).join(', ');
}
// migrazione v1 (una stringa per esercizio) → v2 (mappa muscolo→peso)
function normalizeMuscleGroups(raw) {
  const out = {};
  for (const k in (raw || {})) {
    const v = raw[k];
    if (typeof v === 'string') { const map = parseMuscleMap(v); if (Object.keys(map).length) out[k] = map; }
    else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = v;
  }
  return out;
}

/* ───────────────────────────────────────────────────────────────────
   3c. Motore SFA (Set Frazionari Allenanti) — «SFA 2»
   Un solo principio: ogni set vale da 0 a 1 secondo quanto era vicino al
   cedimento. Il cedimento lo marchi tu (!). Per gli altri set la distanza dal
   cedimento si ricava dagli altri set dello stesso esercizio, quel giorno:
     1. PRIMA del set di riferimento eri almeno forte così: un set più leggero
        o più corto che viene prima era lontano dal cedimento (avvicinamento).
     2. DOPO il set di riferimento un calo è stanchezza: il set conta come
        quello di riferimento, e solo la parte di calo troppo grande per
        essere stanchezza diventa margine.
   Il riferimento è un set a cedimento; senza "!" è il set migliore, presunto
   a qualche ripetizione dal cedimento. Niente soglia "sotto l'85% è
   riscaldamento", niente regole a scatto: una ripetizione o un disco in più
   non fanno mai valere MENO quel set, e un "!" in più non abbassa mai il
   totale dell'esercizio.
   Limite noto e voluto: un set più pesante aggiunto in coda può abbassare i
   set prima, perché dimostra che erano più lontani dal cedimento. Vietarlo
   impedirebbe di riconoscere i riscaldamenti (2x12@20 + 12@30: i 12@20
   tornerebbero a contare).
   ─────────────────────────────────────────────────────────────────── */
const SFA = (() => {
  // Curva Neon: credito per il volume ipertrofico in funzione dei RIR stimati.
  // I nodi sono una convenzione del diario. Fra due nodi il credito è lineare.
  const E_TAB = [[1, 1], [2, 0.90], [3, 0.75], [4, 0.55], [5, 0.30], [6, 0]];
  // Stanchezza, come frazione delle ripetizioni possibili a quel carico
  // [min, stima, max]. Misurata sul diario: fra due set a cedimento consecutivi
  // allo stesso carico le ripetizioni calano del 17% in mediana, meno del 27%
  // tre volte su quattro, meno del 35% nove su dieci.
  //   FATICA — quanto toglie DI SOLITO un set al limite al set dopo (1 su 6):
  //            serve a risalire da un cedimento ai set che lo precedono.
  //   CALO   — fin dove un calo DOPO il riferimento si spiega con la
  //            stanchezza (1 su 4). Qui il dubbio va a tuo favore.
  const FATICA = [0.10, 0.17, 0.27];
  const CALO   = [0.35, 0.25, 0.15];                  // ordine inverso: più calo spiegato = meno margine
  // Solo un set vicino al limite stanca: a 5 o più dal cedimento non lascia fatica.
  const affatica = rir => Math.max(0, Math.min(1, 1 - rir / 5));
  const BANDA_CARICO = [0.7, 1, 1.4];                 // incertezza in più fra carichi diversi
  // margine presunto del set migliore quando l'esercizio non ha nessun "!"  [min, stima, max]
  //   NEUTRO    seduta senza nessun "!": non so se marcavi (le sedute prima del 21/8).
  //   ABITUDINE seduta con dei "!": dal 21/11 i fondamentali si chiudono di proposito a
  //             1–2 ripetizioni dal limite senza "!", e il resto ha "!" sull'ultima serie.
  //             Con la curva Neon il vecchio 3,5 valeva 0,65 a serie; 2 vale 0,90.
  const PRIOR_NEUTRO    = [1, 3, 6];
  const PRIOR_ABITUDINE = [1, 2, 4];
  const SCALA_MIN = 16;                               // la scala delle barre non scende sotto 16 SFA/sett

  const lerp = (tab, x) => {
    if (x <= tab[0][0]) return tab[0][1];
    for (let i = 1; i < tab.length; i++)
      if (x <= tab[i][0]) { const [x0, y0] = tab[i - 1], [x1, y1] = tab[i]; return y0 + (y1 - y0) * (x - x0) / (x1 - x0); }
    return tab[tab.length - 1][1];
  };
  const E = rir => lerp(E_TAB, rir);
  // R — poche ripetizioni contano meno (carichi da forza). Per un set a
  // cedimento conta il CARICO, cioè quante ripetizioni permette da fresco: 5 a
  // cedimento con un carico da 12 sono stanchezza, non un carico pesante. Per
  // un set non marcato contano anche le ripetizioni fatte, così marcarlo non
  // può mai farlo valere meno.
  const R_TAB = [[1, 0.40], [2, 0.50], [3, 0.60], [4, 0.72], [5, 0.85], [6, 1.00], [20, 1.00], [30, 0.90], [40, 0.75], [50, 0.50]];
  const R = cap => lerp(R_TAB, cap);

  const e1 = (L, r) => r <= 1 ? L : L * (1 + r / 30);            // Epley, come l'1RM stimato dell'app
  const capAt = (S, L) => Math.max(0, 30 * (S / L - 1));         // ripetizioni possibili al carico L
  const pos = v => Math.max(0, v);

  function expand(segments) {
    const sets = [];
    (segments || []).forEach((s, si) => {
      const n = Math.min(Math.max(0, s.count | 0), 60);          // un refuso tipo 120x8 non blocca l'app
      for (let j = 0; j < n; j++)
        sets.push({ segIdx: si, reps: s.reps, w: s.weight, warm: !!s.warm,
                    failed: !s.warm && (s.bang === '!!' || (s.bang === '!' && j === n - 1)) });
    });
    return sets;
  }

  // Forza prima di un set non marcato, sapendo quella che resta dopo (carry):
  // è quella più la fatica che il set ha lasciato — tanta se era al limite,
  // niente se era lontano. La fatica toglie una frazione f delle ripetizioni
  // possibili a quel carico: dopo = prima − f·(prima − L). Più forza → più
  // margine → meno fatica: la funzione è decrescente e la soluzione è unica.
  function prima(s, carry, f) {
    if (!(carry > s.L)) return carry;
    const val = Sx => { const phi = f * affatica(capAt(Sx, s.L) - s.reps); return (carry - phi * s.L) / (1 - phi); };
    let lo = carry, hi = (carry - f * s.L) / (1 - f);
    for (let it = 0; it < 40; it++) { const mid = (lo + hi) / 2; if (val(mid) > mid) lo = mid; else hi = mid; }
    return (lo + hi) / 2;
  }

  // Forza disponibile a ogni set (in kg di 1RM equivalente) in uno scenario.
  //   f = fatica tipica, g = calo massimo spiegabile, p = margine del
  //   riferimento (0 se è un "!"). Restituisce anche da quale set viene la
  //   stima di ognuno (rif) e se il calo dopo il riferimento è tutta stanchezza.
  function stati(work, anchored, f, g, p) {
    const n = work.length, S = new Array(n), rif = new Array(n), stanco = new Array(n).fill(false);
    const lastF = anchored ? work.map(s => s.failed).lastIndexOf(true) : -1;
    // 1) All'indietro. Un set a cedimento fissa la forza di quel momento; ai
    //    set precedenti passa quel valore, o quello dei successivi se dimostrano
    //    di più (i dati vincono sul modello: la forza non cresce durante l'esercizio).
    let carry = 0, da = -1;
    for (let i = n - 1; i >= 0; i--) {
      const s = work[i], U = e1(s.L, s.reps + p);
      if (s.failed) { S[i] = U; rif[i] = i; if (U >= carry) { carry = U; da = i; } continue; }
      const via = anchored ? prima(s, carry, f) : carry;
      if (U >= via) { S[i] = carry = U; rif[i] = da = i; }       // è questo set a dire quanta forza c'era
      else { S[i] = carry = via; rif[i] = da; }
    }
    // 2) In avanti, dopo il riferimento (l'ultimo cedimento; senza "!",
    //    dall'inizio). Il set precedente può spiegare un calo fino a g delle sue
    //    ripetizioni possibili, in proporzione a quanto era vicino al suo
    //    limite; sotto quel livello la forza non può essere scesa.
    for (let i = Math.max(1, lastF + 1); i < n; i++) {
      const a = work[i - 1], cap = capAt(S[i - 1], a.L), u = cap > 0 ? Math.min(1, (a.reps + p) / cap) : 1;
      const pavimento = S[i - 1] - g * u * u * pos(S[i - 1] - a.L);
      if (pavimento > S[i]) { S[i] = pavimento; rif[i] = lastF >= 0 ? lastF : Math.min(rif[i - 1], i - 1); }
      else if (rif[i] === i) stanco[i] = true;
    }
    return { S, rif, stanco, lastF };
  }

  // opts: { marcata, tara }  →  { sets, segCredit, total:[min, stima, max], anchored }
  // Ogni set: rir [min, stima, max], c [min, stima, max], src:
  //   ced = a cedimento · prima = prima del riferimento · top = il set migliore
  //   di un esercizio senza "!" · dopo = dopo il riferimento (stanco = il calo
  //   è tutto stanchezza) · nc = senza peso fra set con peso · risc = escluso
  // rif = indice (in sets) del set con cui è confrontato, pari = stesso carico.
  function analyze(ex, opts) {
    opts = opts || {};
    const prior = opts.marcata ? PRIOR_ABITUDINE : PRIOR_NEUTRO;
    const tara = +opts.tara > 0 ? +opts.tara : 0;
    const sets = expand(ex.segments);
    const segCredit = (ex.segments || []).map(() => []);
    const total = [0, 0, 0];

    sets.forEach((s, k) => { s.idx = k; s.L = (s.w || 0) + tara; s.out = s.warm || !(s.reps > 0); });
    const vivi = sets.filter(s => !s.out);
    const conPeso = vivi.some(s => s.L > 0);
    // Tutti senza peso: corpo libero, contano solo le ripetizioni. Alcuni sì e
    // altri no (e nessuna tara): quelli senza peso non sono confrontabili.
    if (!conPeso) vivi.forEach(s => { s.L = 1; });
    else vivi.forEach(s => { if (!(s.L > 0)) s.nc = true; });
    const work = vivi.filter(s => !s.nc);
    const anchored = work.some(s => s.failed);

    let Sfresh = 0;
    if (work.length) {
      // tre scenari: [margine minimo, stima, margine massimo]
      const sc = [0, 1, 2].map(q => stati(work, anchored, FATICA[q], CALO[q], anchored ? 0 : prior[q]));
      const st = sc[1];
      // la forza "da fresco": la migliore dimostrata (più il margine presunto, senza "!")
      Sfresh = work.reduce((m, s, i) => Math.max(m, anchored ? e1(s.L, s.reps) : st.S[i]), 0);
      work.forEach((s, i) => {
        const r = sc.map(x => pos(capAt(x.S[i], s.L) - s.reps));
        const lo = Math.min(r[0], r[1], r[2]), hi = Math.max(r[0], r[1], r[2]);
        const j = st.rif[i];
        s.rif = j >= 0 && j !== i ? work[j].idx : null;
        s.pari = s.rif == null || work[j].L === s.L;
        if (s.failed) { s.rir = [0, 0, 0]; s.src = 'ced'; s.rif = null; return; }
        s.rir = anchored && !s.pari ? [lo * BANDA_CARICO[0], r[1], hi * BANDA_CARICO[2]] : [lo, r[1], hi];
        s.stanco = st.stanco[i];
        s.src = anchored ? (i > st.lastF ? 'dopo' : 'prima')
              : j > i ? 'prima' : st.S[i] >= Sfresh ? 'top' : 'dopo';
      });
    }

    sets.forEach(s => {
      if (s.out) { s.rir = null; s.cap = 0; s.R = 0; s.c = [0, 0, 0]; s.src = 'risc'; }
      else if (s.nc) {
        // senza peso in mezzo a set con peso: conta solo se portato a cedimento
        s.rir = null; s.cap = s.reps; s.R = R(s.reps); s.src = 'nc';
        s.c = s.failed ? [s.R, s.R, s.R] : [0, 0, 0];
      } else {
        s.cap = Math.max(1, capAt(Sfresh, s.L), s.reps);        // ripetizioni che quel carico permette da fresco
        s.R = s.failed ? R(s.cap) : Math.min(R(s.cap), R(s.reps));
        s.c = [E(s.rir[2]) * s.R, E(s.rir[1]) * s.R, E(s.rir[0]) * s.R];   // margine massimo → credito minimo
      }
      segCredit[s.segIdx].push(s.c[1]);
      for (let q = 0; q < 3; q++) total[q] += s.c[q];
    });
    return { sets, segCredit, total, anchored };
  }

  // Muscoli e gruppi di lettura: dentro un gruppo un set fisico vale al
  // massimo 1 (OHP = delt-ant 1 + delt-lat ½ resta UN set di spalle).
  function forExercise(ex, groups, opts) {
    return distribute(analyze(ex, opts), (groups || {})[ex.abbr]);
  }

  function distribute(a, map) {
    const mapped = !!(map && Object.keys(map).some(m => map[m] > 0));
    const perMuscle = {}, perGroup = {}, coefGruppo = {};
    if (mapped) for (const m in map) {
      const c = map[m]; if (!(c > 0)) continue;
      perMuscle[m] = a.total.map(v => v * c);
      const gid = gruppoDiMuscolo(m);
      coefGruppo[gid] = Math.min(1, (coefGruppo[gid] || 0) + c);
    }
    for (const gid in coefGruppo) perGroup[gid] = a.total.map(v => v * coefGruppo[gid]);
    return { ...a, perMuscle, perGroup, mapped };
  }

  // Nella seduta in cui compare almeno un "!", un set non marcato non è
  // arrivato a cedimento. Dove non ce n'è nessuno non si può dire.
  const marcata = sess => ((sess && sess.exercises) || []).some(e => (e.segments || []).some(g => g.bang && !g.warm));

  function sessionRows(exercises, groups, tara) {
    const rows = [];
    const marked = marcata({ exercises });
    for (let i = 0; i < exercises.length;) {
      const first = exercises[i];
      let end = i + 1;
      while (end < exercises.length && exercises[end].abbr === first.abbr) end++;
      const opts = { marcata: marked, tara: tara ? tara(first.abbr) : 0 };
      if (end === i + 1) {
        rows.push(forExercise(first, groups, opts));
      } else {
        const block = exercises.slice(i, end);
        const analysis = analyze({ segments: block.flatMap(ex => ex.segments) }, opts);
        let seg = 0, set = 0;
        for (const ex of block) {
          const segCredit = analysis.segCredit.slice(seg, seg + ex.segments.length);
          const count = segCredit.reduce((n, credits) => n + credits.length, 0);
          const sets = analysis.sets.slice(set, set + count);
          const total = [0, 0, 0];
          for (const item of sets) for (let q = 0; q < 3; q++) total[q] += item.c[q];
          rows.push(distribute({ sets, total, segCredit, anchored: analysis.anchored,
            referenceSets: analysis.sets }, groups?.[ex.abbr]));
          seg += ex.segments.length;
          set += count;
        }
      }
      i = end;
    }
    return rows;
  }

  // cfg: { tara: abbr => kg }
  function forSessions(sessions, groups, cfg) {
    cfg = cfg || {};
    const tot = {}, perGiorno = {}, nonMappati = new Set();
    let credito = 0, ancorato = 0, scritti = 0;
    for (const s of (sessions || [])) {
      const exercises = s.exercises || [];
      const rows = sessionRows(exercises, groups, cfg.tara);
      for (const [index, r] of rows.entries()) {
        const ex = exercises[index];
        credito += r.total[1]; scritti += r.sets.length;
        if (r.anchored) ancorato += r.total[1];
        if (!r.mapped && r.total[2] > 0) nonMappati.add(ex.abbr);
        // L'aggregato ragiona per gruppi di lettura: sono loro ad avere un obiettivo.
        for (const gid in r.perGroup) {
          const t = tot[gid] || (tot[gid] = [0, 0, 0]);
          for (let q = 0; q < 3; q++) t[q] += r.perGroup[gid][q];
          const k = gid + '\n' + s.date;
          perGiorno[k] = (perGiorno[k] || 0) + r.perGroup[gid][1];
        }
      }
    }
    const sedute = {}, picco = {};
    for (const k in perGiorno) {
      if (!(perGiorno[k] > 0)) continue;                 // una seduta conta per un gruppo solo se gli ha dato qualcosa
      const gid = k.split('\n')[0];
      sedute[gid] = (sedute[gid] || 0) + 1; picco[gid] = Math.max(picco[gid] || 0, perGiorno[k]);
    }
    return { tot, sedute, picco, credito, scritti,
             confidenza: credito ? ancorato / credito : 0, nonMappati: [...nonMappati] };
  }

  return { analyze, forExercise, sessionRows, forSessions, marcata, E, R, e1, capAt, SCALA_MIN };
})();

/* ───────────────────────────────────────────────────────────────────
   4. Renderer formattazione voci (ledger style)
   ─────────────────────────────────────────────────────────────────── */
const creditoMedio = a => a && a.length ? a.reduce((x, y) => x + y, 0) / a.length : 1;

// segCredit[i] = credito (0..1) dei set del segmento i: quelli che non contano
// quasi niente portano il segno r, gli altri arretrano in proporzione.
function setTagHtml(seg, credito) {
  let out = '';
  if (credito < 0.15 && !seg.bang) out += '<span class="set-tag warm" title="non conta: troppo lontano dal cedimento">r</span>';
  if (seg.bang) out += '<span class="set-tag bang" title="' +
    (seg.bang === '!!' ? 'tutti i set a cedimento' : 'ultimo set a cedimento') + '">' + seg.bang + '</span>';
  return out;
}

function segsToHtml(segments, segCredit) {
  const cr = i => segCredit ? creditoMedio(segCredit[i]) : 1;
  const wrap = (i, body) => {
    const op = cr(i) >= 0.85 ? 1 : 0.4 + 0.6 * cr(i);
    return `<span class="segpart"${op < 1 ? ` style="opacity:${op.toFixed(2)}"` : ''}>${body}</span>`;
  };
  const tag = i => setTagHtml(segments[i], cr(i));
  const uniqueW = new Set(segments.map(s => s.weight));
  if (uniqueW.size === 1) {
    const setsStr = segments.map((s, i) => {
      const core = s.count > 1
        ? `${s.count}<span class="seg-x">×</span>${s.reps}`
        : `${s.reps}`;
      return wrap(i, core + tag(i));
    }).join(' <span class="seg-plus">+</span> ');
    const w = segments[0].weight;
    return setsStr + (w ? `<span class="seg-at"> @</span><span class="seg-w">${escapeHTML(w)}</span><span class="seg-at"> kg</span>` : '');
  }
  // ' kg' in coda solo se tutti i segmenti sono pesati: con un segmento a
  // corpo libero in coda ("1×8 kg") il suffisso si leggerebbe come un peso
  const allWeighted = segments.every(s => s.weight);
  return segments.map((s, i) => wrap(i,
    `${s.count}<span class="seg-x">×</span>${s.reps}` +
    (s.weight ? `<span class="seg-at">@</span><span class="seg-w">${escapeHTML(s.weight)}</span>` : '') +
    tag(i)
  )).join(' <span class="seg-plus">+</span> ')
  + (allWeighted ? ' <span class="seg-at">kg</span>' : '');
}

const PATTERN_LABEL = { drop:'drop', diamond:'diamante', mix:'misto' };

// Il pattern mostrato ignora i set che non contano: 12@25 + 12@35 + 3x8@45 è
// una rampa di avvicinamento, non un "misto".
function patternForWork(segments, segCredit) {
  const ws = segments.filter((s, i) => s.bang || creditoMedio(segCredit && segCredit[i]) >= 0.15).map(s => s.weight || 0);
  if (new Set(ws).size <= 1) return null;
  const pi = ws.indexOf(Math.max(...ws));
  if (ws.every((w, i) => i === 0 || w <= ws[i - 1])) return 'drop';
  if (pi > 0 && pi < ws.length - 1) return 'diamond';
  return 'mix';
}

function fmtSfa(v) { return (Math.round(v * 10) / 10).toFixed(1).replace('.', ','); }
// Il conto set per set, verificabile a occhio:  0 + 0,4 + 1 + 1 = 2,4 di 4 set
function fmtCr(v) { const r = Math.round(v * 10) / 10; return r <= 0 ? '0' : r >= 1 ? '1' : String(r).replace('.', ','); }
function fmtCr2(v) { return (Math.round(v * 100) / 100).toString().replace('.', ','); }

// Perché un set vale quel numero: una riga per set, a richiesta.
function contoDettaglioHtml(r, tara) {
  const nome = q => q.reps + (q.w != null ? '@' + q.w : '');
  const righe = r.sets.map(s => {
    const x = s.rir ? s.rir[1] : null;
    const rif = s.rif != null ? (r.referenceSets || r.sets)[s.rif] : null;
    // "avvicinamento" quando il set non conta quasi niente (lo stesso limite del segno r)
    const lim = x != null && x < 0.5, lontano = x != null && s.c[1] < 0.15;
    const dist = x == null ? '' : x >= 20 ? 'oltre 20 rip. dal cedimento' : lim ? 'al limite' : '≈ ' + Math.round(x) + ' rip. dal cedimento';
    const potevi = x == null ? '' : 'ne avresti fatte ~' + Math.round(s.reps + x);
    const rifTxt = rif ? (rif.failed ? 'ceduto a ' : 'fatto ') + nome(rif) : '';
    let why;
    if (s.src === 'risc') why = s.warm ? 'escluso con w' : 'zero ripetizioni';
    else if (s.src === 'ced') why = 'cedimento';
    else if (s.src === 'nc') why = s.failed ? 'cedimento' : 'senza peso fra set col peso: non confrontabile (metti una tara in Nomi)';
    else if (s.src === 'top') why = dist + ' — stima: nessun ! in questo esercizio';
    else if (rif && rif.idx > s.idx)              // il confronto è con un set che viene dopo
      why = dist + (lontano ? ' — avvicinamento: dopo hai ' + rifTxt
                  : lim ? ' — subito dopo hai ' + rifTxt
                  : ' — dopo hai ' + rifTxt + ': qui ' + potevi);
    else if (rif)                                 // il confronto è con un set che viene prima
      why = dist + ' — dopo ' + nome(rif) + (rif.failed ? '!' : '') + ', anche da stanco ' + potevi;
    else if (s.src === 'dopo')                    // dopo il riferimento, e il calo si spiega da solo
      why = dist + (r.anchored ? ' — dopo il cedimento: il calo è stanchezza' : ' — come il set migliore: il calo è stanchezza');
    else why = dist + ' — nessun set dopo mostra più forza di questo';
    if (s.src !== 'risc' && s.c[1] > 0 && s.R < 0.95)
      why += s.cap < 6 || s.reps < 6 ? ' · poche ripetizioni: ×' + fmtCr2(s.R)
                                     : ' · carico molto leggero: ×' + fmtCr2(s.R);
    return `<span class="cd-row"><span class="cd-set">${escapeHTML(nome(s) + (s.failed ? '!' : ''))}</span><span class="cd-c">${fmtCr(s.c[1])}</span><span class="cd-why">${why}</span></span>`;
  });
  const nota = tara > 0 ? `<span class="cd-nota">a ogni set si aggiungono ${escapeHTML(tara)} kg di tara (Nomi)</span>` : '';
  return `<span class="conto-det">${nota}${righe.join('')}</span>`;
}

// key: identifica la voce dell'anteprima, per aprire il conto set per set
function sfaLineHtml(ex, r, key) {
  if (!r.sets.length) return '';
  let html = '';
  if (key != null) {
    const aperto = State.contoAperto === key;
    const conto = r.segCredit.map(a => a.map(fmtCr).join('<span class="cr-dot">·</span>')).join(' + ');
    html += `<button class="entry-conto${aperto ? ' open' : ''}" type="button" data-action="conto" data-conto="${escapeHTML(key)}" aria-expanded="${aperto}">${conto} = <b>${fmtSfa(r.total[1])}</b> <span class="sfa-u">su ${r.sets.length} serie</span></button>`;
    if (aperto) html += contoDettaglioHtml(r, taraDi(ex.abbr));
  }
  const parts = Object.entries(r.perGroup).sort((a, b) => b[1][1] - a[1][1])
    .map(([gid, v]) => {
      const g = gruppoInfo(gid);
      return `<span class="sfa-m">${escapeHTML(g.label.toLowerCase())}</span> ${fmtSfa(v[1])}`;
    });
  if (!parts.length) {
    return html + (r.total[2] > 0
      ? `<span class="entry-sfa muted">Muscoli da assegnare · <button class="sfa-link" type="button" data-action="open-nomi-link">Nomi</button></span>`
      : '');
  }
  return html + `<span class="entry-sfa">${parts.join(' <span style="opacity:.45">·</span> ')} <span class="sfa-u">SFA</span></span>`;
}

function entryRowHtml(ex, idx, isPR, compact, r, sourceDate) {
  const safeAbbr = escapeHTML(ex.abbr);
  const safeName = State.glossary[ex.abbr] ? escapeHTML(State.glossary[ex.abbr]) : '';
  const show1RM = ex.estimated1RM && ex.peakWeight && ex.estimated1RM > ex.peakWeight;
  const showVol = ex.volume && ex.isMultiWeight;
  const workPattern = patternForWork(ex.segments, r.segCredit);
  const patternLbl = workPattern && PATTERN_LABEL[workPattern];
  const showMeta = !compact && (show1RM || showVol || patternLbl);

  return `<div class="entry">
    <span class="entry-abbr">${safeAbbr}</span>
    <span class="entry-main">
      ${safeName ? `<span class="entry-name">${safeName}</span>` : ''}
      <span class="entry-segs">${segsToHtml(ex.segments, r.segCredit)}</span>
    </span>
    <span class="entry-right">
      ${isPR && ex.peakWeight ? '<span class="pr-chip">PR</span>' : ''}
      ${ex.peakWeight
        ? `<span class="entry-peak${isPR ? ' pr' : ''}">${escapeHTML(ex.peakWeight)}<span class="pk-u">kg</span></span>`
        : `<span class="entry-peak" style="opacity:0.3">—</span>`}
    </span>
    ${showMeta ? `<span class="entry-meta">
        ${patternLbl ? `<span class="m-pattern ${workPattern}">${patternLbl}</span>` : ''}
        ${showVol ? `<span class="m-vol">${escapeHTML(ex.volume)} kg·r</span>` : ''}
        ${show1RM ? `<span class="m-1rm">~${ex.estimated1RM} 1RM</span>` : ''}
      </span>` : ''}
    ${ex.comment ? `<span class="entry-comment">${escapeHTML(ex.comment)}</span>` : ''}
    ${compact ? `<button class="reuse" data-reuse="${sourceDate}" data-item="${idx}" aria-label="Prepara l’ultima serie di ${safeAbbr}" title="Prepara l’ultima serie">${glyph('arrow')}</button>` : sfaLineHtml(ex, r, ex.abbr + '#' + idx)}
  </div>`;
}

function commentRowHtml(text) {
  return `<div class="entry"><span class="entry-comment solo">${escapeHTML(text)}</span></div>`;
}

function bwRowHtml(weight) {
  return `<div class="bw-entry">
    <span class="bw-key">BW</span>
    <span class="bw-tag">peso corporeo</span>
    <span class="bw-val">${escapeHTML(weight)}<span class="pk-u">kg</span></span>
  </div>`;
}

/* ───────────────────────────────────────────────────────────────────
   5. File .txt (import/export)
   ─────────────────────────────────────────────────────────────────── */
// Le bozze incomplete hanno un’intestazione propria, così possono convivere
// con l’ultima seduta valida della stessa data anche dopo un export/import.
function notebookText() {
  const sessions = new Map(State.sessions.map(s => [s.date, s]));
  const drafts = { ...State.pendingDrafts };
  if (_activeDate && _logInputDirty) drafts[_activeDate] = document.getElementById('logInput').value;
  const draftLines = [];
  for (const [date, text] of Object.entries(drafts).sort(([a], [b]) => a.localeCompare(b))) {
    const raw = text.trim();
    if (!raw || raw === sessions.get(date)?.raw) continue;
    const parsed = isCommittableWorkout(raw);
    if (parsed.valid && raw !== _durableDraftRawByDate.get(date)?.trim()) sessions.set(date, { date, raw });
    else draftLines.push('##### BOZZA ' + date + ' = ' + JSON.stringify(text));
  }
  const header = draftLines.length ? draftLines.join('\n') + '\n\n' : '';
  return header + sessionsToTxt([...sessions.values()], State.glossary, State.muscleGroups, State.exOpts);
}

function sessionsToTxt(sessions, glossary, muscleGroups, exOpts) {
  const glLines = Object.entries(glossary).sort((a,b)=>a[0].localeCompare(b[0])).map(([k,v])=>'## '+k+' = '+v);
  const mgLines = Object.entries(muscleGroups||{}).sort((a,b)=>a[0].localeCompare(b[0]))
    .map(([k,v])=>[k, muscleMapToStr(v)]).filter(([,str])=>str).map(([k,str])=>'### '+k+' = '+str);
  // "####": opzioni per esercizio (notazione, tara). Le versioni precedenti le ignorano.
  const opLines = Object.entries(exOpts||{}).sort((a,b)=>a[0].localeCompare(b[0]))
    .map(([k,v])=>[k, exOptsToStr(v)]).filter(([,str])=>str).map(([k,str])=>'#### '+k+' = '+str);
  const headerLines = [...glLines, ...mgLines, ...opLines];
  const glBlock = headerLines.length ? headerLines.join('\n')+'\n\n' : '';
  // Righe '#' dentro il raw diventerebbero header al re-import (split della
  // sessione): le si esporta declassate a commento '//', semantica invariata.
  const safeRaw = raw => raw.trim().split('\n')
    .map(l => l.trim().startsWith('#') ? '// ' + l.trim().replace(/^#+\s*/, '') : l)
    .join('\n');
  const sesBlock = sessions.slice().sort((a,b)=>b.date.localeCompare(a.date))
    .map(s=>'# '+s.date+'\n'+safeRaw(s.raw)).join('\n\n')+'\n';
  return glBlock + sesBlock;
}

// Valida che la stringa sia una data di calendario REALE (es. 2026-13-45 e
// 2026-02-30 sono respinte): altrimenti new Date(...) lancia/normalizza e fa
// crashare il render del Diario/heatmap.
function isRealISODate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  const dt = new Date(y, mo - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
}

function txtToSessions(txt) {
  txt = String(txt || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');     // file salvati su Windows: senza, le intestazioni restano sporche
  const newGlossary = {};
  const newMuscleGroups = {};
  const newExOpts = {};
  const drafts = {};
  txt.split('\n').forEach(line => {
    if (/^#####\s*BOZZA\b/.test(line)) {
      const match = line.match(/^#####\s*BOZZA (\S+) = (.+)$/);
      if (!match || !isRealISODate(match[1])) throw new Error('Data bozza non valida: ' + line);
      if (Object.hasOwn(drafts, match[1])) throw new Error('Bozza duplicata: ' + match[1]);
      let raw;
      try { raw = JSON.parse(match[2]); } catch {}
      if (typeof raw !== 'string' || !raw.trim()) throw new Error('Bozza non valida: ' + match[1]);
      drafts[match[1]] = raw;
      return;
    }
    const op = line.match(/^####\s*([A-Z]{1,6})\s*=\s*(.+)$/);
    if (op) {
      const o = parseExOpts(op[2]);
      if (Object.keys(o).length) newExOpts[op[1].trim()] = o;
      return;
    }
    // Accetta sia il vecchio formato piatto ("petto") sia quello frazionario
    // ("petto, tricipiti .5"): parseMuscleMap li normalizza entrambi.
    const mg = line.match(/^###\s*([A-Z]{1,6})\s*=\s*(.+)$/);
    if (mg) {
      const map = parseMuscleMap(mg[2]);
      if (Object.keys(map).length) newMuscleGroups[mg[1].trim()] = map;
      return;
    }
    const m = line.match(/^##\s*([A-Z]{1,6})\s*=\s*(.+)$/);
    if (m) newGlossary[m[1].trim()] = m[2].trim();
  });
  // Le righe si leggono con la notazione del file, se ne porta una
  const parseOpts = Object.keys(newExOpts).length ? newExOpts : State.exOpts;
  const newSessions = [];
  const seenDates = new Set();
  const blocks = txt.split(/\n(?=[ \t]*#(?!#))/);
  for (const block of blocks) {
    const lines = block.trim().split('\n');
    if (!/^#(?!#)/.test(lines[0])) continue;
    const dm = lines[0].match(/^#\s*(\d{4}-\d{2}-\d{2})(?:\s+.*)?$/);
    if (!dm || !isRealISODate(dm[1])) throw new Error('Data non valida: ' + lines[0]);
    const date = dm[1];
    if (seenDates.has(date)) throw new Error('Data duplicata: ' + date);
    seenDates.add(date);
    const raw = lines.slice(1).join('\n').trim();
    const parsedLines = parseAllLines(raw, parseOpts);
    const invalid = parsedLines.find(line => line.type === 'invalid');
    if (invalid) throw new Error('Riga non valida (' + date + '): ' + invalid.text);
    const exercises = parsedLines.filter(l=>l.type==='exercise');
    const bwLines = parsedLines.filter(l=>l.type==='bw');
    if (bwLines.length > 1) throw new Error('BW duplicato: ' + date);
    const bwLine = bwLines[0];
    const bodyWeight = bwLine ? bwLine.weight : null;
    if (!exercises.length && !bodyWeight) throw new Error('Seduta priva di esercizi o BW: ' + date);
    newSessions.push({ date, raw, exercises, bodyWeight, lines:parsedLines });
  }
  return { sessions: newSessions.sort((a,b)=>b.date.localeCompare(a.date)), glossary: newGlossary, muscleGroups: newMuscleGroups, exOpts: newExOpts, drafts };
}

/* ───────────────────────────────────────────────────────────────────
   6. SVG Chart — minimal editorial
   ─────────────────────────────────────────────────────────────────── */
function colorForAbbr() { return { line: 'var(--accent)' }; }

// Tutto lo storico resta raggiungibile. Il cursore nativo supporta anche i tasti freccia.
function renderSVGChart(container, pts, color, tooltipUnit) {
  const values = pts.map(p => p.value);
  const lo = Math.min(...values), hi = Math.max(...values);
  const end = pts.length-1;
  const width = container.clientWidth || 316;
  const x = i => 24 + (width-48)*i/end;
  const y = v => lo === hi ? 47 : 80 - (v-lo)/(hi-lo)*65;
  const coords = pts.map((p,i) => x(i)+','+y(p.value));
  const stops = Math.min(end,4);
  const axis = Array.from({length:stops+1},(_,i) => Math.round(i*end/stops));
  const dots = pts.length < 24 ? pts.map((p,i) =>
    `<circle cx="${x(i)}" cy="${y(p.value)}" r="3" fill="var(--base)" stroke-width="1.8"/>`).join('') : '';
  container.innerHTML = `<svg viewBox="0 0 ${width} 94" preserveAspectRatio="none" stroke="${color.line}" aria-hidden="true">
    <path d="M24 15H${width-24} M24 47.5H${width-24} M24 80H${width-24}" stroke="var(--line)" stroke-width="1"/>
    <polyline points="${coords.join(' ')}" stroke-width="2.1" fill="none" vector-effect="non-scaling-stroke"/>
    ${dots}<circle class="selected-point" fill="${color.line}" r="4.6" />
  </svg>
  <div class="chart-axis" aria-hidden="true">${axis.map(i=>`<span style="left:${100*x(i)/width}%">${shortDate(pts[i].date)}</span>`).join('')}</div>
  <input type="range" min="0" max="${end}" value="${end}" step="1" aria-label="Seduta nel grafico">`;
  const slider = container.querySelector('input');
  const labels = container.querySelectorAll('.chart-axis span');
  const select = i => {
    const p = pts[i];
    const dot = container.querySelector('.selected-point');
    dot.setAttribute('cx',x(i));
    dot.setAttribute('cy',y(p.value));
    labels.forEach((label,j) => label.classList.toggle('selected',axis[j]===i));
    slider.setAttribute('aria-valuetext',fmtDateShort(p.date) + ', ' + fmtKg(p.value) + tooltipUnit);
    byId('trendBig').innerHTML = trendBigHtml(pts,tooltipUnit.trim(),i);
  };
  slider.addEventListener('input', () => select(+slider.value));
  slider.addEventListener('click', event => {
    if (!event.detail) return;
    const rect = slider.getBoundingClientRect();
    const i = Math.round(((event.clientX - rect.left) * width/rect.width - 24) / (width-48) * end);
    slider.value = Math.max(0,Math.min(end,i));
    select(+slider.value);
  });
  select(end);
}

/* ───────────────────────────────────────────────────────────────────
   7. File operations
   ─────────────────────────────────────────────────────────────────── */
async function importFromText(text, fileName, fileHandle = null) {
  if (datasetMutationBlocked()) return false;
  if (!(await hydrateApp()) || _hydrationState !== 'ready') {
    showToast('Archivio non disponibile: import annullato');
    return false;
  }
  if (datasetMutationBlocked()) return false;
  let parsed;
  try {
    parsed = txtToSessions(text);
  } catch (e) {
    console.error('Parse error', e);
    showToast(e?.message || 'File non valido');
    return false;
  }
  if (!parsed.sessions.length && !Object.keys(parsed.glossary).length && !Object.keys(parsed.drafts).length &&
      !Object.keys(parsed.muscleGroups).length && !Object.keys(parsed.exOpts).length) {
    showToast('Nessuna sessione trovata');
    return false;
  }
  if (hasUserData() &&
      !confirm(`Sostituire dati, bozze e ${State.sessions.length} sessioni attuali con "${fileName}" (${parsed.sessions.length} sessioni)?`)) {
    return false;
  }
  const operation = beginDatasetMutation();
  const storedSessions = parsed.sessions.map(sessionForStorage);
  // Un file senza righe "####" (versioni precedenti) non azzera le opzioni attuali
  const importedExOpts = Object.keys(parsed.exOpts).length ? parsed.exOpts : { ...State.exOpts };
  _saveState = 'saving';
  renderFileStatus();
  try {
    await queueLocalWrite(() => DB.setMany({
      [CONFIG.SESSIONS]: storedSessions,
      [CONFIG.GLOSSARY]: parsed.glossary,
      [CONFIG.MUSCLE_GROUPS]: parsed.muscleGroups,
      [CONFIG.MUSCLE_GROUPS_V1]: {},
      [CONFIG.DRAFT]: parsed.drafts,
      [CONFIG.EX_OPTS]: importedExOpts,
    }));
  } catch (error) {
    console.error('Import commit failed', error);
    setDatasetBusy(false);
    _saveState = 'error';
    renderFileStatus();
    await resumeAuxiliaryPersistence(operation);
    showToast('Import non salvato: dati attuali intatti');
    resumePendingWorkoutPersistence();
    return false;
  }

  const concurrent = collectConcurrentEdits(operation);
  _notebookVersion++;
  State.fileHandle = fileHandle;
  State.fileName = fileName;
  State.glossary = { ...parsed.glossary };
  State.exOpts = { ...importedExOpts };
  replaceSessionsInMemory(parsed.sessions);
  State.muscleGroups = { ...parsed.muscleGroups };
  State.pendingDrafts = { ...parsed.drafts };
  const rilevate = detectExOpts();
  if (rilevate.length) persistExOpts();
  _durableRawByDate.clear();
  parsed.sessions.forEach(session => _durableRawByDate.set(session.date, session.raw.trim()));
  _durableDraftRawByDate.clear();
  Object.entries(parsed.drafts).forEach(([date, raw]) => _durableDraftRawByDate.set(date, raw));
  _inputBaseRawByDate.clear();
  clearOperationJournal(operation);
  const reconciled = reconcileConcurrentEdits(concurrent);
  setDatasetBusy(false);
  _lastSavedAt = new Date();
  _saveState = Object.keys(State.pendingDrafts).length ? 'dirty' : 'saved';
  _persistErrorShown = false;
  _ncDismissed.clear();
  _arcOpen.clear();
  resetLogContext();
  State.palette = null;
  State.contoAperto = null;
  stopRestTimer();
  renderAfterDatasetMutation();
  let currentSaved = true;
  if (reconciled.hasCurrentDraft) {
    if (!(await autosaveCommit())) currentSaved = await stashCurrentDraft();
  }
  const otherDraftsSaved = await persistConcurrentDrafts(reconciled.draftDates, concurrent.currentDate);
  const n = parsed.sessions.length;
  const draftWarning = currentSaved && otherDraftsSaved ? '' : ' · ⚠ bozza nel recupero';
  const avviso = rilevate.length ? ' · ' + rilevate.join(' · ') + ' · si cambia in Nomi' : '';
  showToast(`Importate ${n} ${n === 1 ? 'sessione' : 'sessioni'}${reconciled.merged ? ' · testo in corso unito' : ''}${draftWarning}${avviso}`, avviso ? 8000 : undefined);
  return true;
}

function handleOpenFile() {
  if (datasetMutationBlocked()) return;
  // File System Access API (desktop Chrome/Edge): consente "Salva" diretto sul file scelto
  if ('showOpenFilePicker' in window) {
    (async () => {
      try {
        const [h] = await window.showOpenFilePicker({
          types: [{ description: 'Workout Log', accept: { 'text/plain': ['.txt'] } }],
        });
        await _fileWriteChain;
        const file = await h.getFile();
        const text = await file.text();
        // Adotta l'handle solo a import riuscito: mai bindare l'autosave a un file non valido
        await importFromText(text, file.name, h);
      } catch (e) {
        if (e.name !== 'AbortError') {
          console.error('showOpenFilePicker failed', e);
          showToast('Errore apertura');
        }
      }
    })();
    return;
  }

  // Fallback per iOS Safari / PWA standalone.
  // Critico: l'input deve essere già nel DOM e raggiungibile per iOS standalone.
  // Niente "accept" — alcune versioni iOS filtrano via i .txt da iCloud/Drive.
  const inp = document.getElementById('hiddenFileInput');
  if (!inp) { showToast('Picker non disponibile'); return; }
  inp.value = '';      // reset, altrimenti onchange non scatta se rischiamo lo stesso file
  inp.removeAttribute('accept');
  // click() sincrono dentro il gesture handler (questa funzione è chiamata da addEventListener click)
  inp.click();
}

async function handleHiddenFileChange(e) {
  const inp = e.target;
  try {
    const f = inp.files && inp.files[0];
    if (!f) { showToast('Nessun file scelto'); return; }
    const text = await f.text();
    await importFromText(text, f.name);
  } catch (err) {
    console.error('File read failed', err);
    showToast('Lettura fallita');
  } finally {
    inp.value = '';
  }
}

async function rebindFile() {
  if (_hydrationState !== 'ready' || datasetMutationBlocked()) {
    showToast('Attendi il caricamento del quaderno');
    return;
  }
  const version = _notebookVersion;
  try {
    const handle = await window.showSaveFilePicker({
      suggestedName: State.fileName || 'workout_log.txt',
      types: [{description:'Workout Log',accept:{'text/plain':['.txt']}}],
    });
    if (version !== _notebookVersion || _datasetBusy) return;
    const prev = State.fileHandle, prevName = State.fileName;
    State.fileHandle = handle;
    State.fileName = handle.name;
    renderFileStatus();
    const saved = await queueFsSave(handle);
    if (version !== _notebookVersion || State.fileHandle !== handle) return;
    if (saved) showToast('Salvato ✓');
    else { State.fileHandle = prev; State.fileName = prevName; renderFileStatus(); }
  } catch (error) {
    if (error.name !== 'AbortError') showToast('Errore collegamento file');
  }
}

async function handleDownloadFile() {
  if (_hydrationState !== 'ready' || _datasetBusy) {
    showToast('Attendi il caricamento del quaderno prima di esportare');
    return;
  }
  const content = notebookText();
  const fileName = State.fileName||'workout_log.txt';
  const file = new File([content], fileName, {type:'text/plain'});
  if (navigator.canShare && navigator.canShare({files:[file]})) {
    try { await navigator.share({files:[file]}); return; }
    catch(e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  const blobUrl = URL.createObjectURL(new Blob([content],{type:'text/plain'}));
  a.href = blobUrl;
  a.download = fileName; a.click();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
  showToast('Esportato ✓');
}

function buildGeminiBrief(maxSessions = 5) {
  const today = todayStr();
  const recent = [];
  let lastBw = null;
  for (const s of State.sessions) {
    if (s.date > today) continue;
    if (!lastBw && s.bodyWeight != null) lastBw = s;
    if (recent.length < maxSessions && s.exercises?.length) recent.push(s);
    if (recent.length >= maxSessions && lastBw) break;
  }

  const sfaSummary = giorni => {
    const { sessions, settimane } = sfaWindow(giorni, today);
    if (!sessions.length) return 'nessuna seduta';
    const r = SFA.forSessions(sessions, State.muscleGroups, { tara: taraDi });
    const rows = Object.entries(r.tot)
      .map(([gid, v]) => ({ label: gruppoInfo(gid).label, val: v[1] / settimane }))
      .sort((a, b) => b.val - a.val)
      .map(e => `${e.label} ${fmtSfa(e.val)}`);
    return `${sessions.length} sed. · ${rows.join(', ') || 'nessun muscolo mappato'}`;
  };

  const lines = [
    `[Diario Palestra · aggiornamento al ${today}]`,
    lastBw ? `Ultimo BW: ${lastBw.bodyWeight} kg (${lastBw.date})` : 'Ultimo BW: non registrato',
    `SFA 7g: ${sfaSummary(7)}`,
    `SFA 30g/sett: ${sfaSummary(30)}`,
    '',
    `Ultime ${recent.length} sedute:`,
  ];
  for (const s of recent) {
    lines.push(`# ${s.date}`);
    lines.push((s.raw || '').trim());
  }
  const draftDate = _activeDate || today;
  const activeDraft = (State.pendingDrafts[draftDate] || '').trim();
  if (activeDraft && activeDraft !== _durableRawByDate.get(draftDate)?.trim() &&
      !recent.some(s => s.date === draftDate && s.raw.trim() === activeDraft)) {
    lines.push('', `Bozza aperta (${draftDate}):`, activeDraft);
  }
  lines.push(
    '',
    '---',
    'Contesto di oggi (compila prima di inviare):',
    '- Turni / sonno ultime 48h: ',
    '- Orario seduta / semaforo (🟢/🟡/🔴): ',
    '- Domanda: '
  );
  return lines.join('\n');
}

async function handleCopyGeminiContext() {
  if (_hydrationState !== 'ready' || _datasetBusy) {
    showToast('Attendi il caricamento del quaderno prima di copiare');
    return;
  }
  const text = buildGeminiBrief(5);
  let copied = false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try { await navigator.clipboard.writeText(text); copied = true; }
    catch { copied = false; }
  }
  if (!copied) {
    let ta;
    try {
      ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      copied = document.execCommand('copy');
    } catch { copied = false; }
    finally { ta?.remove(); }
  }
  showToast(copied ? 'Copiato negli appunti' : 'Copia non riuscita');
}

async function handleNewFile() {
  if (datasetMutationBlocked()) return;
  if (!(await hydrateApp()) || _hydrationState !== 'ready') {
    showToast('Archivio non disponibile: reset annullato');
    return;
  }
  if (datasetMutationBlocked()) return;
  if (hasUserData() && !confirm('Nuovo archivio? Sessioni e bozze attuali verranno eliminate.')) return;
  const operation = beginDatasetMutation();
  _saveState = 'saving';
  renderFileStatus();
  try {
    await queueLocalWrite(() => DB.setMany({
      [CONFIG.SESSIONS]: [],
      [CONFIG.GLOSSARY]: {},
      [CONFIG.MUSCLE_GROUPS]: {},
      [CONFIG.MUSCLE_GROUPS_V1]: {},
      [CONFIG.DRAFT]: {},
      [CONFIG.EX_OPTS]: {},
    }));
  } catch (error) {
    console.error('Reset failed', error);
    setDatasetBusy(false);
    _saveState = 'error';
    renderFileStatus();
    await resumeAuxiliaryPersistence(operation);
    showToast('Reset non riuscito: dati intatti');
    resumePendingWorkoutPersistence();
    return;
  }

  const concurrent = collectConcurrentEdits(operation);
  if (_inputRevision === operation.revision && concurrent.currentDate === operation.date) {
    concurrent.currentDate = todayStr();
  }
  _notebookVersion++;
  State.fileHandle = null; State.fileName = null;
  State.exOpts = {};
  replaceSessionsInMemory([]);
  State.glossary = {};
  State.muscleGroups = {};
  State.contoAperto = null;
  State.pendingDrafts = {};
  _durableRawByDate.clear();
  _durableDraftRawByDate.clear();
  _inputBaseRawByDate.clear();
  clearOperationJournal(operation);
  const reconciled = reconcileConcurrentEdits(concurrent);
  setDatasetBusy(false);
  _lastSavedAt = new Date();
  _saveState = Object.keys(State.pendingDrafts).length ? 'dirty' : 'saved';
  _ncDismissed.clear();
  _arcOpen.clear();
  resetLogContext();
  State.palette = null;
  stopRestTimer();
  renderAfterDatasetMutation();
  let currentSaved = true;
  if (reconciled.hasCurrentDraft) {
    if (!(await autosaveCommit())) currentSaved = await stashCurrentDraft();
  }
  const otherDraftsSaved = await persistConcurrentDrafts(reconciled.draftDates, concurrent.currentDate);
  const draftWarning = currentSaved && otherDraftsSaved ? '' : ' · ⚠ bozza nel recupero';
  showToast('Nuovo archivio creato' + (reconciled.merged ? ' · testo in corso unito' : '') + draftWarning);
}

/* ───────────────────────────────────────────────────────────────────
   8. Storage
   ─────────────────────────────────────────────────────────────────── */
let _persistErrorShown = false;
async function persistGlossary() {
  if (_datasetBusy) {
    persistGlossaryDebounced(_glossaryRetryDelay);
    return false;
  }
  const pending = { ...State.glossary };
  if (_hydrationState !== 'ready' && !(await hydrateApp())) return false;
  State.glossary = { ...State.glossary, ...pending };
  try {
    await queueLocalWrite(() => DB.set(CONFIG.GLOSSARY, { ...State.glossary }));
    _glossaryRetryDelay = 2500;
    if (State.fileHandle) queueFsSave();
    return true;
  } catch (error) {
    _saveState = 'error';
    renderFileStatus();
    const delay = _glossaryRetryDelay;
    _glossaryRetryDelay = Math.min(delay * 2, 30000);
    persistGlossaryDebounced(delay);
    if (!_persistErrorShown) { _persistErrorShown = true; showToast('⚠ Nomi non salvati'); }
    return false;
  }
}

let _glossaryDebounce = null, _muscleGroupsDebounce = null;
let _glossaryRetryDelay = 2500, _muscleGroupsRetryDelay = 2500;
function persistGlossaryDebounced(delay = 600) {
  clearTimeout(_glossaryDebounce);
  _glossaryDebounce = setTimeout(() => {
    _glossaryDebounce = null;
    persistGlossary();
  }, delay);
}
function persistMuscleGroupsDebounced(delay = 600) {
  clearTimeout(_muscleGroupsDebounce);
  _muscleGroupsDebounce = setTimeout(() => {
    _muscleGroupsDebounce = null;
    persistMuscleGroups();
  }, delay);
}
async function persistMuscleGroups() {
  if (_datasetBusy) {
    persistMuscleGroupsDebounced(_muscleGroupsRetryDelay);
    return false;
  }
  const pending = { ...State.muscleGroups };
  if (_hydrationState !== 'ready' && !(await hydrateApp())) return false;
  State.muscleGroups = { ...State.muscleGroups, ...pending };
  try {
    await queueLocalWrite(() => DB.set(CONFIG.MUSCLE_GROUPS, { ...State.muscleGroups }));
    _muscleGroupsRetryDelay = 2500;
    if (State.fileHandle) queueFsSave();
    return true;
  } catch (error) {
    _saveState = 'error';
    renderFileStatus();
    const delay = _muscleGroupsRetryDelay;
    _muscleGroupsRetryDelay = Math.min(delay * 2, 30000);
    persistMuscleGroupsDebounced(delay);
    if (!_persistErrorShown) { _persistErrorShown = true; showToast('⚠ Gruppi non salvati'); }
    return false;
  }
}

let _exOptsDebounce = null, _exOptsRetryDelay = 2500;
function persistExOptsDebounced(delay = 600) {
  clearTimeout(_exOptsDebounce);
  _exOptsDebounce = setTimeout(() => {
    _exOptsDebounce = null;
    persistExOpts();
  }, delay);
}
async function persistExOpts() {
  if (_datasetBusy) {
    persistExOptsDebounced(_exOptsRetryDelay);
    return false;
  }
  const pending = { ...State.exOpts };
  if (_hydrationState !== 'ready' && !(await hydrateApp())) return false;
  State.exOpts = { ...State.exOpts, ...pending };
  try {
    await queueLocalWrite(() => DB.set(CONFIG.EX_OPTS, { ...State.exOpts }));
    _exOptsRetryDelay = 2500;
    if (State.fileHandle) queueFsSave();
    return true;
  } catch (error) {
    _saveState = 'error';
    renderFileStatus();
    const delay = _exOptsRetryDelay;
    _exOptsRetryDelay = Math.min(delay * 2, 30000);
    persistExOptsDebounced(delay);
    if (!_persistErrorShown) { _persistErrorShown = true; showToast('⚠ Opzioni non salvate'); }
    return false;
  }
}

/* ───────────────────────────────────────────────────────────────────
   9. UI helpers
   ─────────────────────────────────────────────────────────────────── */
let toastTimer;
// ms: per gli avvisi da leggere con calma (opzioni rilevate), che vanno a capo
function showToast(msg, ms) {
  const el = document.getElementById('toast');
  el.textContent = msg; el.classList.add('show');
  el.classList.toggle('long', !!ms);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(()=>el.classList.remove('show'), ms || 2200);
}

function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}
const _fmtWeekday = new Intl.DateTimeFormat('it-IT', {weekday: 'long'});
const _fmtShort = new Intl.DateTimeFormat('it-IT', {weekday:'short',day:'numeric',month:'short',year:'numeric'});
const _fmtSession = new Intl.DateTimeFormat('it-IT', {weekday:'long',day:'numeric',month:'long'});
const _fmtChart = new Intl.DateTimeFormat('it-IT', {day:'numeric',month:'short'});
const _fmtMonthOnly = new Intl.DateTimeFormat('it-IT', {month: 'long'});
const _fmtDowShort = new Intl.DateTimeFormat('it-IT', {weekday: 'short'});

// Difensive: dati legacy potrebbero contenere date non valide; mai lasciar
// lanciare RangeError da Intl.format(Invalid Date) — si ripiega sulla stringa.
function fmtDateShort(d) { const dt = new Date(d+'T12:00:00'); return isNaN(dt) ? d : _fmtShort.format(dt); }
function fmtDateSession(d) { const dt = new Date(d+'T12:00:00'); return isNaN(dt) ? d : _fmtSession.format(dt); }
function fmtDateChart(d) { const dt = new Date(d+'T12:00:00'); return isNaN(dt) ? d : _fmtChart.format(dt); }
// Volume: sopra la tonnellata si legge meglio in t ("1.84 t" come sul quaderno)
function fmtTon(v) {
  return v >= 1000 ? { v: (v/1000).toFixed(v >= 10000 ? 1 : 2), u: 't' } : { v: String(v), u: 'kg' };
}
const _reduceMotion = () => window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;

const _fmtClock = new Intl.DateTimeFormat('it-IT', {hour: '2-digit', minute: '2-digit'});
function renderFileStatus() {
  const sub = document.getElementById('headerSub');
  const error = _saveState === 'error';
  let label = 'Sul dispositivo';
  if (error) label = _journalAvailable && Object.keys(getRecoveryJournal()).length ? 'Errore · recupero attivo' : 'Non salvato';
  else if (_saveState === 'loading') label = 'In apertura';
  else if (_saveState === 'saving') label = 'Salvataggio…';
  else if (_saveState === 'dirty') label = 'Bozza';
  else if (_lastSavedAt) label = 'Salvato ' + _fmtClock.format(_lastSavedAt);
  sub.textContent = label;
  sub.classList.toggle('warn',error);
  sub.classList.toggle('busy',_saveState !== 'saved');
  const trigger = document.getElementById('btnFileMenu');
  if (trigger) {
    trigger.classList.toggle('bound', !!State.fileHandle);
    trigger.classList.toggle('warn',error);
  }
}

/* ─── Menù file (backup) ─────────────────────────────────────────
   Un solo tasto in topbar: dentro, azioni etichettate e una riga di
   stato che dice sempre dove vivono i dati (file collegato / dispositivo). */
let _fileMenuOpen = false;

function updateFileMenu() {
  const st = document.getElementById('fmStatus');
  const bind = document.getElementById('fmBind');
  const canFs = 'showSaveFilePicker' in window;
  // Su iOS/Safari non esiste la File System Access API: la voce "collega" sparisce
  bind.style.display = canFs ? '' : 'none';
  const name = State.fileName ? escapeHTML(State.fileName) : '';
  if (State.fileHandle) {
    st.innerHTML = '<strong>' + name + '</strong><br>collegato — ogni modifica scrive sul file';
    document.getElementById('fmBindTitle').textContent = 'Cambia file collegato';
    document.getElementById('fmBindSub').textContent = 'scegli un’altra destinazione';
  } else {
    st.innerHTML = (name ? 'origine: <strong>' + name + '</strong><br>' : '')
      + 'i dati vivono su questo dispositivo'
      + (canFs ? '' : '<br>esporta un .txt come backup');
    document.getElementById('fmBindTitle').textContent = 'Collega un file';
    document.getElementById('fmBindSub').textContent = 'd’ora in poi ogni modifica si salva lì';
  }
}

function toggleFileMenu(open) {
  _fileMenuOpen = open === undefined ? !_fileMenuOpen : open;
  if (_fileMenuOpen) updateFileMenu();
  document.getElementById('fileMenu').classList.toggle('open', _fileMenuOpen);
  document.getElementById('fileMenuBackdrop').classList.toggle('open', _fileMenuOpen);
  document.getElementById('btnFileMenu').setAttribute('aria-expanded', String(_fileMenuOpen));
}

function renderTopbarMark() {
  const tabs = document.getElementById('tabContainer');
  tabs?.style?.setProperty?.('--pos',TABS.indexOf(State.currentTab));
}

function refreshAllViews() {
  initLogTab();
  if (State.currentTab === 'storico') { renderStorico(); if (_nomiOpen) renderGlossario(); }
  if (State.currentTab === 'trend') renderTrend();
}

function handleTabSwitch(tab) {
  closeSheet();
  clearTimeout(_searchTimer);
  if (_fileMenuOpen) toggleFileMenu(false);
  // Uscendo da "Oggi" consolida subito quanto scritto: mai lasciare
  // l'autosave a metà quando si cambia zona.
  if (State.currentTab === 'log' && tab !== 'log') { autosaveCommit(); stashCurrentDraft(); }
  State.currentTab = tab;
  renderTopbarMark();
  document.querySelectorAll('.tab-item').forEach(b => {
    const selected = b.dataset.tab === tab;
    b.classList.toggle('active', selected);
    b.setAttribute('aria-selected', String(selected));
  });
  TABS.forEach(t => {
    const el = document.getElementById('tab-'+t);
    el.classList.toggle('hidden', t !== tab);
  });
  if (tab==='scheda') {viewedPlan = Math.max(0,activePlan());renderScheda()}
  if (tab==='storico') { renderStorico(); if (_nomiOpen) renderGlossario(); }
  if (tab==='trend') renderTrend();
  if (tab==='log') {renderLogPreview();renderHeroStats()}
  // Reset istantaneo: uno smooth-scroll dopo lo swap del contenuto può
  // essere cancellato dal re-layout e lasciare lo scroll a metà.
  document.getElementById('scroller').scrollTop = 0;
}

function initLogTab() {
  const di = document.getElementById('logDateInput');
  di.max = todayStr();
  if (!di.value) di.value = todayStr();
  handleLogDateChange();
  renderNeglected();
}

// Rollover del giorno: una PWA iOS può restare in background per giorni.
// Al ritorno in foreground si riallineano data attiva, topbar e viste.
let _lastSeenToday = todayStr();
function handleAppResume() {
  if (_hydrationState === 'error') hydrateApp();
  const today = todayStr();
  if (today === _lastSeenToday) return;
  const wasToday = _lastSeenToday;
  _lastSeenToday = today;
  renderTopbarMark();
  const di = document.getElementById('logDateInput');
  di.max = today;
  if (di.value === wasToday) {
    // L'utente era sul "vecchio oggi": avanza al nuovo oggi.
    // L'eventuale bozza è già in pendingDrafts (stash su backgrounding).
    di.value = today;
    handleLogDateChange();
    if (State.pendingDrafts[wasToday]) showToast('Bozza del ' + fmtDateChart(wasToday) + ' conservata');
  } else {
    renderHero(); renderHeroStats(); renderLogPreview();
  }
  renderNeglected();
  if (State.currentTab === 'storico') renderStorico();
  if (State.currentTab === 'trend') renderTrend();
}


const byId = id => document.getElementById(id);
const weightFormat = new Intl.NumberFormat('it-IT', {useGrouping:'always', maximumFractionDigits:2});
const fmtKg = value => weightFormat.format(value);
const shortDate = date => date.slice(8,10) + '.' + date.slice(5,7);
const cap = str => str.charAt(0).toUpperCase() + str.slice(1);
const glyph = name => {
  const shape = { down:'m6 9 6 6 6-6', right:'m9 6 6 6-6 6', arrow:'M4 12h16m-7-7 7 7-7 7',
    check:'m4 12 5 5L20 6', help:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 4.5 2.6C12 12.4 12 13 12 14M12 17v.1' };
  return `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${shape[name]}"/></svg>`;
};

// Una scheda è una traccia facoltativa. Il diario rimane l'unica fonte delle serie.
const plansByDate = new Map();
const planStorageKey = 'ledger.plan.current';
function rememberPlan(date, index) {
  if (date) plansByDate.set(date,index);
  else plansByDate.clear();
  // Solo contesto di lavoro. Nessuna modifica al formato del diario.
  try {
    if (!date) sessionStorage.removeItem(planStorageKey);
    else if (date===todayStr()) sessionStorage.setItem(planStorageKey,JSON.stringify({date,index}));
  } catch { /* Il diario resta utilizzabile anche senza memoria di sessione. */ }
}
function resetLogContext() {
  rememberPlan(null);
  undoStack.length = 0;
  lastTypedAt = 0;
  viewedPlan = 0;
  document.querySelectorAll('.qa-fields input').forEach(field => {field.value = ''});
}
const activePlan = () => plansByDate.get(_activeDate) ?? -1;
const planCode = index => ['Ant A','Post A','Ant B','Post B'][index] || 'Libera';
const planRow = (code, index = activePlan()) => SCHEDA[index]?.righe.find(r => r[0] === code);
const exerciseName = code => State.glossary[code] || planRow(code)?.[1] ||
  SCHEDA.flatMap(p => p.righe).find(r => r[0] === code)?.[1] || '';
const countSets = ex => ex.segments.reduce((count, s) => count + s.count, 0);
const inputCode = () => (byId('qaAbbr')?.value || '').trim().toUpperCase();
let viewedPlan = 0;
let logLines = [];
let lastEditorText = '';
let lastEditorDate = null;
const undoStack = [];
let lastTypedAt = 0;

function renderHero() {
  const date = _activeDate || todayStr();
  const dt = new Date(date+'T12:00:00');
  const label = byId('heroDay');
  const long = _fmtWeekday.format(dt);
  label.textContent = cap(window.innerWidth < 364 && long.length > 7 ? _fmtDowShort.format(dt) : long);
  byId('heroNum').textContent = String(dt.getDate()).padStart(2,'0');
  byId('heroMonth').textContent = dt.toLocaleDateString('it-IT',{month:'short'});
  byId('pickDate')?.setAttribute('aria-label','Cambia data, ' + fmtDateShort(date));
  byId('dayNext').disabled = date >= todayStr();
  if (byId('restTimer')) byId('restTimer').hidden = date !== todayStr();
  if (byId('summaryTitle')) byId('summaryTitle').textContent = date === todayStr() ? 'Serie di oggi' : 'Serie del ' + fmtDateChart(date);
}

function strokes(count, goal) {
  const n = Math.min(7, Math.max(goal, count));
  return '<span class="strokes" aria-hidden="true">' + Array.from({length:n}, (_,i) =>
    i < count ? '<i class="lit"></i>' : '<i></i>').join('') + '</span>';
}

function sessionCounts(exercises) {
  const counts = new Map();
  for (const ex of exercises) {
    counts.set(ex.abbr, (counts.get(ex.abbr) || 0) + countSets(ex));
  }
  return counts;
}

function renderHeroStats() {
  const text = byId('logInput').value;
  const exercises = parseAllLines(text).filter(l => l.type === 'exercise');
  const counts = sessionCounts(exercises);
  const total = [...counts.values()].reduce((a,b) => a+b, 0);
  const volume = exercises.reduce((n, ex) => n + (ex.volume || 0), 0);
  const stats = byId('heroStats');
  stats.innerHTML = `<b>${total}</b> serie <i>·</i> <b>${fmtKg(volume)}</b> kg`;
  stats.setAttribute('aria-label', `${total} serie, ${fmtKg(volume)} kg. Riepilogo`);
  byId('planLabel').textContent = planCode(activePlan());
  byId('summaryCount').textContent = counts.size === 1 ? '1 esercizio' : counts.size + ' esercizi';
  byId('summaryTraces').innerHTML = [...counts].map(([code,n]) => strokes(n,planRow(code)?.[2] || n)).join('');
  renderEditor(text);
  updateComposer();
}

function formatLine(text, item) {
  if (!item || item.type === 'invalid') return escapeHTML(text);
  const start = text.indexOf('//');
  const body = start < 0 ? text : text.slice(0,start);
  return escapeHTML(body).replace(/^(\s*)([a-z]+)/i,'$1<b>$2</b>')
    .replace(/([@×+]|[xX](?=\d))/g,'<em>$1</em>').replace(/(!+)/g,'<strong>$1</strong>') +
    (start < 0 ? '' : '<span class="comment">'+escapeHTML(text.slice(start))+'</span>');
}

// A fuoco il testo è sempre quello nativo, anche durante una composizione da tastiera.
function renderEditor(text) {
  const mirror = byId('mirror');
  if (!mirror) return;
  if (lastEditorDate !== _activeDate || text !== lastEditorText) {
    undoStack.length = 0;
    lastEditorText = text;
    lastEditorDate = _activeDate;
  }
  byId('undoLog').disabled = !undoStack.length;
  logLines = text ? text.split('\n').map(line => ({line, item:parseAllLines(line)[0]})) : [];
  mirror.innerHTML = logLines.map(({line,item},index) => {
    const isEx = item?.type === 'exercise';
    const note = isEx ? (item.volume ? fmtKg(item.volume)+' kg' : countSets(item)+' serie') : '';
    return `<div class="line${item?.type === 'invalid'?' bad':''}"><span class="ink" aria-hidden="true">${formatLine(line,item)}</span>${note ?
      `<button class="note" data-recall="${index}" aria-label="Richiama ${escapeHTML(item.abbr)}, ${note}">${note}</button>` : ''}</div>`;
  }).join('');
  alignNotes();
}

function alignNotes() {
  const mirror = byId('mirror');
  if (!mirror?.clientWidth) return;
  mirror.style.transform = 'translateY(-' + byId('logInput').scrollTop + 'px)';
  const notes = [...mirror.querySelectorAll('.note')];
  for (const note of notes) note.hidden = false;
  const conflicts = notes.map(note => {
    const ink = note.previousElementSibling.getBoundingClientRect();
    return ink.height > note.offsetHeight || ink.right + 6 > note.getBoundingClientRect().left;
  });
  notes.forEach((note,i) => {note.hidden = conflicts[i]});
}

function rememberEdit(before, typed) {
  const now = Date.now();
  if (lastEditorDate !== _activeDate || before !== lastEditorText) undoStack.length = 0;
  if (!typed || now - lastTypedAt > 750 || !undoStack.length) {
    undoStack.push({text:before, start:_restStart, code:_restAbbr});
    if (undoStack.length > 50) undoStack.shift();
  }
  lastTypedAt = typed ? now : 0;
  lastEditorDate = _activeDate;
  lastEditorText = byId('logInput').value;
  if (byId('undoLog')) byId('undoLog').disabled = false;
}

function undoEdit() {
  const editor = byId('logInput');
  if (!undoStack.length || editor.value !== lastEditorText || lastEditorDate !== _activeDate || _datasetBusy) return;
  const old = undoStack.pop();
  lastTypedAt = 0;
  lastEditorText = editor.value = old.text;
  stopRestTimer();
  if (old.start && Date.now() - old.start < REST_MAX_MS) startRestTimer(old.code, old.start);
  captureCurrentDraftSync();
  schedulePreviewAndDraft();
  renderHeroStats();
  renderLogPreview();
  editor.scrollTop = editor.scrollHeight;
  alignNotes();
}

function updateComposer() {
  const code = inputCode();
  if (!byId('qaName')) return;
  const row = planRow(code);
  const n = logLines.reduce((t,line) => t + (line.item?.abbr === code ? countSets(line.item) : 0),0);
  byId('qaName').textContent = code ? exerciseName(code) || (code === 'BW' ? 'Peso corporeo' : 'Esercizio libero') : 'Scegli esercizio';
  byId('qaCount').innerHTML = row ? `<b>${n}/${row[2]}</b> · ${row[3]} rip.` : n ? `<b>${n} serie</b>` : '';
  byId('qaAbbr').classList.toggle('long',code.length > 4);
  byId('qaWeight').classList.toggle('long',byId('qaWeight').value.length > 4);
  byId('mirror').querySelectorAll('.line').forEach((el,i) => el.classList.toggle('current', logLines[i]?.item?.abbr === code));
}

function lastSeries(code) {
  const today = logLines.findLast(line => line.item?.abbr === code)?.item;
  if (today) return today.segments.at(-1);
  const past = State.sessions.find(s => s.date < (_activeDate || todayStr()) && s.exercises.some(e => e.abbr === code));
  return past?.exercises.findLast(e => e.abbr === code)?.segments.at(-1);
}

function prepareExercise(code, segment = lastSeries(code)) {
  const row = planRow(code);
  byId('qaAbbr').value = code;
  byId('qaReps').value = segment?.reps ?? row?.[3].split('–')[0] ?? '';
  byId('qaWeight').value = segment ? segment.weight ?? '' : row?.[4].match(/^[\d.,]+/)?.[0] || '';
  updateQaHint();
  updateComposer();
}

function renderExerciseChoices() {
  const search = byId('exerciseQuery').value.toLowerCase().trim();
  const plan = SCHEDA[activePlan()];
  const codes = new Set([...(plan?.righe || []).map(r => r[0]), ...logLines.map(l => l.item?.abbr),
    ...State.sessions.flatMap(s => s.exercises.map(ex => ex.abbr)), ...Object.keys(State.glossary),
    ...SCHEDA.flatMap(p => p.righe.map(r => r[0]))]);
  const choices = [...codes].filter(k => k && (k+' '+exerciseName(k)).toLowerCase().includes(search));
  byId('exerciseList').innerHTML = '<button class="choice" data-free>Scrivi una nuova sigla</button>' +
    choices.map(code => {
      const prev = lastSeries(code);
      const note = prev ? prev.reps + (prev.weight ? '@'+prev.weight : ' rip.') : '';
      return `<button class="choice" data-code="${escapeHTML(code)}"><b>${escapeHTML(code)}</b><span>${escapeHTML(exerciseName(code))}</span><small>${note}</small></button>`;
    }).join('');
}

function openSheet(type, title, content = '') {
  const sheet = byId('sheet');
  byId('sheetTitle').textContent = title;
  for (const panel of sheet.querySelectorAll('section')) panel.hidden = panel.id !== type+'Sheet';
  if (type === 'exercise') {
    byId('exerciseQuery').value = '';
    renderExerciseChoices();
  }
  if (type === 'recap') { renderLogPreview(); updateQaHint(); }
  if (type === 'detail') byId('detailSheet').innerHTML = content;
  if (!sheet.open) sheet.showModal();
  sheet.scrollTop = 0;
}

function closeSheet() {
  if (byId('sheet')?.open) byId('sheet').close();
}

/* ───────────────────────────────────────────────────────────────────
   9b. Neglected (esercizi non allenati da N giorni)
   ─────────────────────────────────────────────────────────────────── */
const NEG_MIN_DAYS = 5;      // mostra solo se >= 5 giorni
const NEG_MAX_DAYS = 60;     // esclude oltre 60 giorni (abbandonati)
const NEG_TOP_EX = 6;

function computeNeglected() {
  if (!State.sessions.length) return [];
  const today = new Date(); today.setHours(12,0,0,0);

  const cutoff = new Date(today); cutoff.setDate(today.getDate() - NEG_MAX_DAYS);
  const firstDay = cutoff.getFullYear() + '-' + String(cutoff.getMonth() + 1).padStart(2, '0') + '-' + String(cutoff.getDate()).padStart(2, '0');
  const lastByAbbr = new Map();
  for (const s of State.sessions) {
    if (s.date < firstDay) break;
    for (const e of s.exercises) {
      if (!lastByAbbr.has(e.abbr)) lastByAbbr.set(e.abbr, s.date);
    }
  }

  const daysSince = (dateStr) => {
    const d = new Date(dateStr + 'T12:00:00');
    return Math.round((today - d) / 86400000);
  };

  return [...lastByAbbr.entries()]
    .map(([abbr, date]) => ({
      abbr,
      name: State.glossary[abbr] || '',
      days: daysSince(date),
    }))
    .filter(e => e.days >= NEG_MIN_DAYS && e.days <= NEG_MAX_DAYS)
    .sort((a, b) => b.days - a.days)
    .slice(0, NEG_TOP_EX);
}

function neglectedDayClass(days) {
  if (days >= 21) return 'hot';
  if (days >= 14) return 'warm';
  return '';
}

function renderNeglected() {
  const fold = document.getElementById('neglectedFold');
  const wrap = document.getElementById('neglectedWrap');
  const meta = document.getElementById('neglectedMeta');
  if (!fold || !wrap || !meta) return;

  const exercises = computeNeglected();
  if (!exercises.length) {
    fold.style.display = 'none';
    fold.open = false;
    wrap.innerHTML = '';
    return;
  }
  fold.style.display = '';

  const maxDays = exercises[0].days;
  const sumCls = neglectedDayClass(maxDays);
  meta.className = 'neg-sum-meta ' + sumCls;
  meta.innerHTML = `${exercises.length} · ${maxDays}g max <span class="neg-sum-dot"></span>`;

  wrap.innerHTML = exercises.map(e => {
    const cls = neglectedDayClass(e.days);
    return `<button class="neg-row" data-abbr="${escapeHTML(e.abbr)}" type="button">
      <span class="neg-abbr">${escapeHTML(e.abbr)}</span>
      <span class="neg-name${e.name ? '' : ' dim'}">${e.name ? escapeHTML(e.name) : '—'}</span>
      <span class="neg-days ${cls}">${e.days} g</span>
    </button>`;
  }).join('');
}

function handleNeglectedClick(e) {
  const btn = e.target.closest('.neg-row');
  if (!btn) return;
  const abbr = btn.dataset.abbr;
  if (abbr) fillQuickAddAbbr(abbr);
}

function fillQuickAddAbbr(abbr) {
  closeSheet();
  prepareExercise(abbr);
}

function handleLogDateChange() {
  const input = document.getElementById('logDateInput');
  const date = input.value;
  const today = todayStr();
  input.max = today;
  if (!isRealISODate(date) || date > today) {
    input.value = _activeDate || today;
    return;
  }
  autosaveCommit();      // consolida la data che si sta lasciando
  stashCurrentDraft();   // e conserva come bozza ciò che non parsa
  const changed = _activeDate !== date;
  if (changed) State.contoAperto = null;
  _activeDate = date;
  const draft = State.pendingDrafts[date];
  const session = getSessByDate().get(date);
  const shownRaw = draft !== undefined ? draft : (session ? session.raw : '');
  document.getElementById('logInput').value = shownRaw;
  if (changed) {
    byId('logInput').scrollTop = 0;
    for (const id of ['qaAbbr','qaReps','qaWeight']) {
      const field = byId(id);
      if (field) field.value = '';
    }
  }
  _logInputDirty = draft !== undefined;
  if (_hydrationState === 'ready') {
    _inputBaseRawByDate.set(date, _durableDraftRawByDate.has(date)
      ? _durableDraftRawByDate.get(date) : (session?.raw || ''));
  }
  renderHero();
  renderHeroStats();
  renderLogPreview();
  updateQaHint();
}

function handleEditSession(date) {
  handleTabSwitch('log');
  document.getElementById('logDateInput').value = date;
  handleLogDateChange();   // stasha la bozza corrente e carica la data richiesta
}

function handleQuickAdd(bang = false) {
  const abbr = document.getElementById('qaAbbr').value.trim().toUpperCase();
  const setsEl = document.getElementById('qaSets');
  const setsRaw = setsEl?.value?.trim() || '';
  const sets = setsRaw ? Number(setsRaw) : 1;
  const repsRaw = document.getElementById('qaReps').value.trim();
  const reps = Number(repsRaw);
  const weightRaw = document.getElementById('qaWeight').value.trim().replace(',', '.');
  const weight = weightRaw ? Number(weightRaw) : null;
  if (!/^[A-Z]{1,6}$/.test(abbr) || abbr==='BW') {
    showToast(abbr==='BW'?'Scrivi il peso nel diario, es. BW 78.5':'Usa una sigla da 1 a 6 lettere');
    document.getElementById('qaAbbr').focus();
    return;
  }
  if (!/^\d{1,2}$/.test(repsRaw) || !Number.isInteger(sets) || sets < 1 || sets > 20 || !Number.isInteger(reps) || reps < 1 || reps > 99) {
    showToast('Set e ripetizioni devono essere positivi');
    document.getElementById('qaReps').focus();
    return;
  }
  if (weight !== null && (!/^\d+(?:\.\d+)?$/.test(weightRaw) || !Number.isFinite(weight) || weight <= 0)) {
    showToast('Il peso deve essere maggiore di zero');
    document.getElementById('qaWeight').focus();
    return;
  }

  const ta = document.getElementById('logInput');
  // Foglio vuoto ma sessione salvata (e non svuotato dall'utente): si riparte
  // dal salvato — con l'autosave un append qui non deve MAI sostituire la sessione
  if (!ta.value.trim() && !_logInputDirty) {
    const sess = getSessByDate().get(_activeDate || todayStr());
    if (sess) ta.value = sess.raw;
  }
  const before = ta.value;
  const lines = ta.value ? ta.value.split('\n') : [];
  // Rimuove righe vuote in coda: un newline finale non deve impedire il merge
  // con l'ultima serie ne' creare un buco prima di un nuovo esercizio.
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const lastLine = lines[lines.length - 1] || '';

  // Il merge testuale va fatto sulla riga RI-PARSATA: manipolare la stringa
  // con regex corrompeva pesi globali ("LP 12+10+8 @40") e commenti inline.
  const cm = lastLine.match(/^(.*?)\s*(\/\/.*)$/);
  const lastBody = cm ? cm[1] : lastLine;
  const lastComment = cm ? cm[2] : '';
  const parsedLast = parseWorkoutLine(lastBody);

  const serialize = segments => {
    const explicit = isInv(abbr) || segments.some(s => s.weight == null);
    return segments.map(s => (s.count > 1 ? s.count + 'x' : '') + s.reps
      + (s.weight == null ? '' : (explicit ? 'rip@' : '@') + s.weight)
      + (s.warm ? 'w' : '') + (s.bang || '')).join(' + ');
  };
  const newSeg = { count: sets, reps, weight, warm: false, bang: bang ? '!' : null };

  if (parsedLast && parsedLast.abbr === abbr) {
    const segs = parsedLast.segments.map(s => ({ ...s }));
    const tail = segs[segs.length - 1];
    // Un blocco già chiuso da '!' (o marcato riscaldamento) non si fonde:
    // la serie successiva apre un blocco nuovo.
    if (tail.reps === newSeg.reps && (tail.weight ?? null) === (newSeg.weight ?? null) &&
        !tail.bang && !tail.warm) {
      tail.count += newSeg.count;
      if (bang) tail.bang = '!';   // "l'ultima del blocco è andata a cedimento"
    } else {
      segs.push(newSeg);
    }
    lines[lines.length - 1] = abbr + ' ' + serialize(segs) + (lastComment ? ' ' + lastComment : '');
  } else {
    lines.push(abbr + ' ' + serialize([newSeg]));
  }

  ta.value = lines.join('\n');
  rememberEdit(before,false);
  captureCurrentDraftSync();
  schedulePreviewAndDraft();
  renderHeroStats();
  renderLogPreview();
  ta.scrollTop = ta.scrollHeight;
  if (byId('mirror')?.clientWidth) alignNotes();
  if (document.activeElement?.closest?.('.quickadd')) document.activeElement.blur();
  // Timer di recupero: solo per l'oggi reale — su una data passata non ha senso
  if ((_activeDate || todayStr()) === todayStr()) startRestTimer(abbr);
}

/* ───────────────────────────────────────────────────────────────────
   9c. Riposo — timer di recupero opzionale
   Conta il tempo dall'ultima serie aggiunta. Nessuna configurazione,
   nessuna notifica: un promemoria quieto, che si può ignorare o saltare.
   ─────────────────────────────────────────────────────────────────── */
const REST_MAX_MS = 6 * 60 * 1000;   // oltre 6 minuti non è più riposo
let _restStart = null, _restAbbr = null, _restTick = null;

function startRestTimer(abbr, start = Date.now()) {
  _restStart = start;
  _restAbbr = abbr;
  clearInterval(_restTick);
  _restTick = setInterval(renderRestTimer, 1000);
  renderRestTimer();
}

function stopRestTimer() {
  clearInterval(_restTick);
  _restTick = null; _restStart = null; _restAbbr = null;
  renderRestTimer();
}

function renderRestTimer() {
  const el = byId('restTimer');
  if (!el?.querySelector) return;
  const elapsed = _restStart ? Math.max(0,Date.now() - _restStart) : 0;
  if (elapsed >= REST_MAX_MS) {stopRestTimer();return}
  const time = Math.floor(elapsed/60000)+':'+String(Math.floor(elapsed/1000)%60).padStart(2,'0');
  el.querySelector('.rc-time').textContent = _restStart ? time : '';
  el.setAttribute('aria-label', _restStart ? 'Ferma recupero '+time+(_restAbbr?' dopo '+_restAbbr:'') : 'Avvia cronometro');
}

function renderLogPreview() {
  const targetDate = _activeDate || todayStr();
  const rawText = document.getElementById('logInput').value;
  const allLines = parseAllLines(rawText);
  const exercises = allLines.filter(l => l.type === 'exercise');
  const invalidLines = allLines.filter(l => l.type === 'invalid');
  const bwLines = allLines.filter(l => l.type === 'bw');

  const existingSession = getSessByDate().get(targetDate);
  const isEmpty = exercises.length === 0 && bwLines.length === 0;

  // Con l'autosave l'eliminazione non è mai implicita: il bottone appare
  // solo quando è stato l'utente a svuotare il testo di una sessione salvata.
  document.getElementById('btnDeleteDay').classList.toggle('show',
    isEmpty && !!existingSession && _logInputDirty);

  const warnEl = document.getElementById('reviewWarnings');
  const alert = byId('invalidWarnings');
  alert.hidden = !(invalidLines.length || bwLines.length>1);
  alert.textContent = alert.hidden ? '' : 'Controlla la bozza ›';
  if (invalidLines.length || bwLines.length > 1) {
    warnEl.innerHTML = '<strong>Correggi queste righe per salvare la seduta</strong>'
      + invalidLines.map(l => `<br><code>${escapeHTML(l.text)}</code>`).join('')
      + (bwLines.length > 1 ? '<br><code>BW può comparire una sola volta</code>' : '');
    warnEl.style.display = '';
  } else { warnEl.style.display = 'none'; }

  const el = document.getElementById('preview');
  const visibleLines = allLines.filter(l => l.type !== 'invalid');
  let shownExercises = exercises;
  if (!visibleLines.length) {
    // Il report mostra la sessione salvata quando il foglio è vuoto
    if (existingSession && existingSession.exercises.length && !_logInputDirty) {
      el.innerHTML = renderPreviewEntries(existingSession.lines || (existingSession.lines = parseAllLines(existingSession.raw)), targetDate, 'sessione salvata');
      shownExercises = existingSession.exercises;
    } else {
      el.innerHTML = `<div class="section-rule"><h3>Sessione</h3></div>
        <div class="preview-hint">Aggiungi una serie con + oppure scrivila nel diario.</div>`;
      shownExercises = [];
    }
  } else {
    el.innerHTML = renderPreviewEntries(visibleLines, targetDate, `sessione · ${exercises.length} ${exercises.length === 1 ? 'voce' : 'voci'}${bwLines.length ? ' · BW ' + bwLines[0].weight + ' kg' : ''}`);
  }
  renderNameCard(shownExercises);
}

function renderPreviewEntries(lines, targetDate, label) {
  const prMap = getCachedPRs();
  // Ogni snapshot contiene i record precedenti alla sua seduta.
  let historicalPRs = prMap.get(targetDate);
  if (!historicalPRs) {
    const next = [...prMap.keys()].find(date => date > targetDate);
    historicalPRs = prMap.get(next) || prMap.latest;
  }
  let html = '';
  if (label) {
    html += `<div class="section-rule"><h3>${escapeHTML(label)}</h3></div>`;
  }
  html += '<div class="entries">';
  let idx = 0;
  const rows = SFA.sessionRows(lines.filter(l => l.type === 'exercise'), State.muscleGroups, taraDi);
  lines.forEach(item => {
    if (item.type === 'exercise') {
      const isPR = item.peakWeight != null && (historicalPRs[item.abbr] == null || item.peakWeight > historicalPRs[item.abbr]);
      html += entryRowHtml(item, idx, isPR, false, rows[idx]);
      idx++;
    } else if (item.type === 'comment') {
      html += commentRowHtml(item.text);
    } else if (item.type === 'bw') {
      html += bwRowHtml(item.weight);
    }
  });
  html += '</div>';
  return html;
}

// Eliminazione esplicita: appare solo dopo che l'utente ha svuotato il
// foglio di una sessione salvata, e chiede sempre conferma.
async function handleDeleteDay() {
  if (datasetMutationBlocked()) return;
  const targetDate = _activeDate || todayStr();
  if (!getSessByDate().get(targetDate)) return;
  if (!confirm('Eliminare l\'allenamento del ' + fmtDateShort(targetDate) + '?')) return;
  if (_hydrationState !== 'ready' && !(await hydrateApp())) {
    showToast('Archivio non disponibile: eliminazione annullata');
    return;
  }
  if (datasetMutationBlocked()) return;
  const operation = beginDatasetMutation();
  _saveState = 'saving';
  renderFileStatus();
  let committed;
  try {
    committed = await queueLocalWrite(() => DB.mutateWorkout(targetDate, null, null));
  } catch (error) {
    console.error('Delete failed', error);
    setDatasetBusy(false);
    _saveState = 'error';
    renderFileStatus();
    await resumeAuxiliaryPersistence(operation);
    showToast('Eliminazione non riuscita: sessione conservata');
    resumePendingWorkoutPersistence();
    return;
  }
  const concurrent = collectConcurrentEdits(operation);
  applyCommittedDay(targetDate, committed);
  const committedDrafts = normalizeStoredDrafts(committed.drafts);
  _durableDraftRawByDate.clear();
  Object.entries(committedDrafts).forEach(([date, raw]) => _durableDraftRawByDate.set(date, raw));
  clearOperationJournal(operation, targetDate);
  State.pendingDrafts = { ...committedDrafts, ...recoveryDrafts() };
  const reconciled = reconcileConcurrentEdits(concurrent);
  setDatasetBusy(false);
  _lastSavedAt = new Date();
  _saveState = Object.keys(State.pendingDrafts).length ? 'dirty' : 'saved';
  renderAfterDatasetMutation();
  const auxiliarySaved = await resumeAuxiliaryPersistence(operation);
  let currentSaved = true;
  if (reconciled.hasCurrentDraft) {
    if (!(await autosaveCommit())) currentSaved = await stashCurrentDraft();
  }
  const otherDraftsSaved = await persistConcurrentDrafts(reconciled.draftDates, concurrent.currentDate);
  if (State.fileHandle) queueFsSave();
  const draftWarning = currentSaved && otherDraftsSaved && auxiliarySaved ? '' : ' · ⚠ dati nel recupero';
  showToast('Allenamento eliminato' + (reconciled.merged ? ' · nuovo testo conservato' : '') + draftWarning);
}

/* ───────────────────────────────────────────────────────────────────
   9d. Nome nuovo — battesimo inline delle sigle sconosciute
   L'app non conosce una sigla? La si battezza qui, una volta sola,
   senza cambiare schermata. Il glossario completo vive in Archivio › Nomi.
   ─────────────────────────────────────────────────────────────────── */
const _ncDismissed = new Set();
let _ncAbbr = null, _ncSuggMap = null, _ncSuggOn = false;

// Mentre si scrive il nome, la mappa muscoli suggerita si aggiorna dal vivo:
// un tocco per accettarla, il fino si fa in Archivio › Nomi.
function renderNcSugg() {
  const wrap = document.getElementById('ncSugg');
  if (!wrap) return;
  wrap.innerHTML = _ncSuggMap
    ? `<button class="nc-chip${_ncSuggOn ? ' on' : ''}" type="button" data-action="nc-sugg">muscoli: ${escapeHTML(muscleMapLabel(_ncSuggMap))}</button>`
    : '<span class="gl-nomusc">i muscoli si assegnano in Archivio › Nomi</span>';
}

function renderNameCard(exercises) {
  const host = document.getElementById('nameCard');
  if (!host) return;
  const unknown = [...new Set((exercises || []).map(e => e.abbr))]
    .filter(a => !State.glossary[a] && !_ncDismissed.has(a));
  if (!unknown.length) { host.innerHTML = ''; _ncAbbr = null; return; }
  const abbr = unknown[0];
  // Già mostrata per questa sigla: non ricostruire il DOM (perderebbe
  // il testo che l'utente sta digitando a ogni refresh del report)
  if (abbr === _ncAbbr && host.firstElementChild) return;
  _ncAbbr = abbr;
  _ncSuggMap = Object.keys(State.muscleGroups[abbr] || {}).length ? null : suggerisciPerNome(abbr);
  _ncSuggOn = !!_ncSuggMap;
  host.innerHTML = `<div class="name-card">
    <div class="nc-label">Nome per <strong>${escapeHTML(abbr)}</strong></div>
    <input class="nc-input" id="ncInput" type="text" placeholder="es. Pulldown" autocomplete="off" autocorrect="off" spellcheck="false">
    <div class="nc-chips" id="ncSugg"></div>
    <div class="nc-actions">
      <button class="nc-skip" type="button" data-action="nc-skip">non ora</button>
      <button class="nc-done" type="button" data-action="nc-done">fatto</button>
    </div>
  </div>`;
  renderNcSugg();
}

function handleNameCardInput(e) {
  if (e.target.id !== 'ncInput' || !_ncAbbr) return;
  if (Object.keys(State.muscleGroups[_ncAbbr] || {}).length) return;
  const next = suggerisciPerNome(e.target.value + ' ' + _ncAbbr);
  if (JSON.stringify(next) === JSON.stringify(_ncSuggMap)) return;
  _ncSuggMap = next;
  _ncSuggOn = !!next;
  renderNcSugg();
}

function handleNameCardClick(e) {
  if (datasetMutationBlocked()) return;
  const suggBtn = e.target.closest('[data-action="nc-sugg"]');
  if (suggBtn) {
    _ncSuggOn = !_ncSuggOn;
    renderNcSugg();
    return;
  }
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (!action || !_ncAbbr) return;
  const abbr = _ncAbbr;
  if (action === 'nc-skip') {
    _ncDismissed.add(abbr);
    _ncAbbr = null;
    renderLogPreview();
    return;
  }
  if (action === 'nc-done') {
    const name = document.getElementById('ncInput').value.trim();
    const map = _ncSuggOn && _ncSuggMap ? { ..._ncSuggMap } : null;
    _ncDismissed.add(abbr);
    _ncAbbr = null;
    if (!name && !map) { renderLogPreview(); return; }
    if (name) State.glossary[abbr] = name;
    if (map) { State.muscleGroups[abbr] = map; persistMuscleGroups(); }
    persistGlossary();   // persiste e, se c'è un file collegato, lo riscrive
    showToast(name ? abbr + ' = ' + name : abbr + ' → ' + muscleMapLabel(map));
    renderLogPreview();
  }
}

/* ───────────────────────────────────────────────────────────────────
   10. Heatmap
   ─────────────────────────────────────────────────────────────────── */
function renderHeatmap() {
  const host = byId('heatmapWrap');
  const weeks = 8;
  const now = todayStr(), training = getSessByDate();
  const start = new Date(now+'T12:00:00Z');
  start.setUTCDate(start.getUTCDate() - (start.getUTCDay()+6)%7 - 7*(weeks-1));
  let month = '', months = '', count = 0;
  let cells = [...'LMMGVSD'].map(d => '<span>'+d+'</span>').join('');
  for (let i=0;i<weeks*7;i++) {
    const d = new Date(+start + i*86400000);
    const date = d.toISOString().slice(0,10), session = training.get(date);
    if (i%7===3 && d.getUTCMonth()!==month) {
      months += `<span style="left:${Math.floor(i/7)*100/weeks}%">${d.toLocaleDateString('it-IT',{month:'short',timeZone:'UTC'})}</span>`;
      month = d.getUTCMonth();
    }
    const trained = session?.exercises?.length && date<=now;
    const failed = trained && SFA.marcata(session);
    if (trained) count++;
    const desc = fmtDateShort(date)+(trained?(failed?', seduta con cedimento':', seduta'):session?', peso corporeo':'');
    cells += `<button class="cell${trained?' trained':''}${failed?' failed':''}${date===now?' now':''}${date>now?' future':''}"
      ${session?'data-session="'+date+'"':'disabled'} aria-label="${desc}" title="${desc}"></button>`;
  }
  _hmStats = {count,weeks};
  host.innerHTML = `<div class="heat"><div class="map"><div class="months">${months}</div><div class="cells">${cells}</div></div>
    <div class="legend"><span class="on">Seduta</span><span class="current">Oggi</span><span class="flag">Con !</span><span>Riposo</span></div></div>`;
}
let _hmStats = {count:0, weeks:8};
const _arcOpen = new Set();
let _nomiOpen = false;

function renderArcHead() {
  const el = byId('arcHead');
  if (!el) return;
  const {count,weeks} = _hmStats;
  el.innerHTML = `<div><h1>Archivio</h1><p>${count} ${count===1?'seduta':'sedute'} in ${weeks} settimane</p></div>
    <button class="arc-nomi" data-action="open-nomi">Nomi</button>`;
}

function viewSession(date, group) {
  const s = getSessByDate().get(date);
  if (!s) return;
  const back = group ? `<button class="back-group" data-group="${escapeHTML(group)}">‹ Torna al gruppo</button>` : '';
  openSheet('detail',cap(fmtDateShort(date)),back+sessionDetailHtml(s)+
    `<button class="done" data-edit="${date}">Apri nel diario</button>`);
}

function sessionDetailHtml(s) {
  const prMap = getCachedPRs();
  const lines = s.lines || (s.lines = parseAllLines(s.raw));
  const historicalPRs = prMap.get(s.date) || {};
  let body = '<div class="entries">';
  let idx = 0;
  const rows = SFA.sessionRows(lines.filter(l => l.type === 'exercise'), State.muscleGroups, taraDi);
  lines.forEach(item => {
    if (item.type === 'exercise') {
      const isPR = item.peakWeight != null && (historicalPRs[item.abbr] == null || item.peakWeight > historicalPRs[item.abbr]);
      body += entryRowHtml(item, idx, isPR, true, rows[idx], s.date);
      idx++;
    } else if (item.type === 'comment') {
      body += commentRowHtml(item.text);
    } else if (item.type === 'bw') {
      body += bwRowHtml(item.weight);
    }
  });
  body += '</div>';
  return body;
}

function toggleNomi(open) {
  _nomiOpen = open;
  document.getElementById('arcMain').style.display = open ? 'none' : '';
  document.getElementById('nomiView').hidden = !open;
  if (open) renderGlossario(); else renderStorico();
  document.getElementById('scroller').scrollTop = 0;
}

function renderStorico({skipStats=false}={}) {
  if (_nomiOpen) return;
  if (!skipStats) {renderHeatmap(); renderArcHead()}
  const normalize = value => value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
  const query = normalize((byId('storicoSearch').value || '').trim());
  byId('heatmapWrap').hidden = !!query;
  const result = [];
  let month = '';
  for (const s of State.sessions) {
    const exs = s.exercises;
    const match = query && (exs.find(e => e.abbr.toLowerCase()===query) ||
      exs.find(e=>normalize(e.abbr+' '+exerciseName(e.abbr)).includes(query)));
    const dates = [s.date,s.date.replaceAll('-',''),shortDate(s.date),shortDate(s.date).replace('.','/'),fmtDateShort(s.date),fmtDateSession(s.date)];
    if (query && !match && !normalize(dates.join(' ')).includes(query) && !(s.bodyWeight && query==='bw')) continue;
    const ordered = match ? [match,...exs.filter(ex=>ex!==match)] : exs;
    const preview = ordered.slice(0,2).map(ex=>{
      const first=ex.segments[0];
      const snippet=(first.count>1?first.count+'×':'')+first.reps+(first.weight?'@'+fmtKg(first.weight):'');
      return `<span class="${match===ex?'matched':''}">${escapeHTML(ex.abbr)} ${snippet}${first.bang?'<em>'+first.bang+'</em>':''}${ex.segments.length>1?' …':''}</span>`;
    }).join(' · ');
    const rest = ordered.slice(2).map(e=>escapeHTML(e.abbr)).join(' · ');
    const total = exs.reduce((n,ex)=>n+countSets(ex),0);
    const open = _arcOpen.has(s.date);
    const dt = new Date(s.date+'T12:00:00');
    const key = s.date.slice(0,7);
    const title = cap(_fmtDowShort.format(dt))+' '+fmtDateChart(s.date);
    const volume = exs.reduce((n,ex)=>n+ex.volume,0);
    const heading = month===key ? '' : `<div class="resultName">${cap(_fmtMonthOnly.format(dt))} ${key.slice(0,4)}</div>`;
    month = key;
    result.push(heading+`<button class="arc-row${open?' open':''}" data-date="${s.date}" aria-expanded="${open}">
      <span class="dayinfo"><span class="histTitle">${title} ${volume?'<b>'+fmtKg(volume)+' kg</b>':''}<small>${total?total+' serie':'Peso'}</small></span>
      <span class="firstEx">${preview || (s.bodyWeight?'BW '+fmtKg(s.bodyWeight)+' kg':'')}</span>
      ${rest?'<span class="moreEx">'+rest+'</span>':''}</span>${glyph('right')}</button>`+
      (open?`<div class="arc-detail">${sessionDetailHtml(s)}<div class="arc-detail-actions">
        <button class="session-edit" data-action="edit" data-date="${s.date}">Modifica</button></div></div>`:''));
  }
  byId('storicoContent').innerHTML = result.join('') ||
    `<p class="empty-state">${query?'Nessuna seduta trovata.':'Le sedute che registri in Oggi compaiono qui. Puoi anche importare un diario .txt dalla cartellina.'}</p>`;
}

/* ───────────────────────────────────────────────────────────────────
   12. Andamento — un esercizio, un numero grande, un grafico
   ─────────────────────────────────────────────────────────────────── */

// Numero grande + delta sugli ultimi 3 mesi (o dall'inizio se non bastano)
function trendBigHtml(pts, unit, index = pts.length-1) {
  const point = pts[index];
  const cutoff = new Date(point.date+'T12:00:00Z');
  cutoff.setUTCMonth(cutoff.getUTCMonth()-3);
  const from = cutoff.toISOString().slice(0,10);
  let base = pts.find(p => p.date >= from);
  if (!base || base.date >= point.date) base = pts[0];
  const delta = +(point.value - base.value).toFixed(2);
  const dates = base === point ? fmtDateShort(point.date) : shortDate(base.date)+' – '+shortDate(point.date);
  return `<span class="trend-big">
    <span class="tb-val">${fmtKg(point.value)}<span class="u">${unit}</span>${glyph('down')}</span>
    <span class="tb-delta">${base !== point ? (delta > 0 ? '+' : '')+fmtKg(delta)+' '+unit : ''}<small>${dates}</small></span>
  </span>`;
}

function renderTrend({ chartOnly = false } = {}) {
  if (!chartOnly) renderSFA();
  const allAbbrs = [...new Set(State.sessions.flatMap(s => s.exercises.map(e => e.abbr)))].sort();
  const hasBW = State.sessions.some(s => s.bodyWeight);
  if (hasBW) allAbbrs.unshift('BW');

  const sel = document.getElementById('exSelect');
  const seg = document.getElementById('metricSeg');
  const prev = sel.value;
  if (!chartOnly) {
    // Le option portano anche il nome esteso: "BP · Panca piana"
    const sig = allAbbrs.map(a => a + '=' + exerciseName(a)).join('|');
    if (sel.dataset.sig !== sig) {
      sel.innerHTML = allAbbrs.length ? allAbbrs.map(a => {
        const name = a === 'BW' ? 'Peso corporeo' : exerciseName(a);
        return `<option value="${escapeHTML(a)}">${escapeHTML(a)}${name ? ' · ' + escapeHTML(name) : ''}</option>`;
      }).join('') : '<option>—</option>';
      sel.dataset.sig = sig;
      // prev può non esistere più (es. dopo import): un value senza match
      // lascerebbe la select vuota con selectedIndex -1. Di default si parte
      // da un esercizio vero, non da BW.
      const recent = State.sessions.find(s=>s.exercises.length)?.exercises[0].abbr;
      sel.value = allAbbrs.includes(prev) ? prev : (recent || allAbbrs[0] || '');
    }
  }

  const abbr = sel.value;
  const codeLabel = !chartOnly && byId('trendCode');
  if (codeLabel) {
    codeLabel.textContent = allAbbrs.length ? abbr : '';
    byId('trendName').textContent = allAbbrs.length ? (abbr==='BW'?'Peso corporeo':exerciseName(abbr)||'Esercizio libero') : 'Andamento';
    sel.disabled = !allAbbrs.length;
  }
  const empty = document.getElementById('trendEmpty');
  const chartWrap = document.getElementById('chartWrap');
  const bigEl = document.getElementById('trendBig');
  const grid = document.getElementById('statsGrid');
  const banner = document.getElementById('stagnationBanner');

  const showGrid = cards => {
    grid.style.display = cards.length ? '' : 'none';
    grid.innerHTML = cards.map(({ label, val, u, sub, cls }) => `
      <div class="stat-cell">
        <div class="stat-cell-val ${cls || ''}">${val}${u ? `<span class="u">${u}</span>` : ''}</div>
        <div class="stat-cell-lbl">${label}</div>
        ${sub ? `<div class="stat-cell-sub ${cls || ''}">${sub}</div>` : ''}
      </div>`).join('');
  };

  if (!allAbbrs.length) {
    seg.style.display = 'none';
    empty.innerHTML = `<div class="empty-state">
      <div class="es-mark">∅</div>
      <div class="es-title">Nessun dato</div>
      <div class="es-body">Importa un file .txt o inizia a registrare.</div>
    </div>`;
    chartWrap.style.display = 'none';
    bigEl.innerHTML = '';
    showGrid([]);
    banner.style.display = 'none';
    return;
  }

  if (abbr === 'BW') {
    seg.style.display = 'none';
    banner.style.display = 'none';
    const pts = State.sessions.filter(s => s.bodyWeight).map(s => ({ date: s.date, value: s.bodyWeight })).sort((a, b) => a.date.localeCompare(b.date));
    bigEl.innerHTML = pts.length ? trendBigHtml(pts, 'kg') : '';
    if (pts.length < 2) {
      empty.innerHTML = `<div class="empty-state">
        <div class="es-mark">·</div>
        <div class="es-title">${pts.length === 1 ? 'Prima rilevazione' : 'Nessun dato BW'}</div>
        <div class="es-body">${pts.length === 1 ? 'Il grafico comparirà alla prossima pesata.' : 'Scrivi <code>BW 78.5</code> nel diario.'}</div>
      </div>`;
      chartWrap.style.display = 'none';
      showGrid([]);
      return;
    }
    const minBW = Math.min(...pts.map(p => p.value)), maxBW = Math.max(...pts.map(p => p.value));
    const delta = +(pts[pts.length - 1].value - pts[0].value).toFixed(1);
    showGrid([
      { label: 'rilevazioni', val: pts.length, u: '', cls: '' },
      { label: 'range', val: minBW + '–' + maxBW, u: 'kg', cls: '' },
      { label: 'variazione', val: (delta > 0 ? '+' : '') + delta, u: 'kg', cls: delta < 0 ? 'up' : delta > 0 ? 'dn' : '' }
    ]);
    empty.innerHTML = ''; chartWrap.style.display = '';
    renderSVGChart(chartWrap, pts, colorForAbbr('BW'), ' kg');
    return;
  }

  seg.style.display = '';
  const metric = State.trendMetric;
  seg.querySelectorAll('.seg-btn').forEach(b => {
    const selected = b.dataset.metric === metric;
    b.classList.toggle('on', selected);
    b.setAttribute('aria-selected', String(selected));
  });
  const pts = State.sessions
    .filter(s => s.exercises.some(e => e.abbr === abbr))
    .map(s => {
      const ex = aggregateSessionExercise(s, abbr);
      return { date: s.date, value: metric === 'peak' ? (ex.peakWeight || 0) : metric === 'volume' ? (ex.volume || 0) : (ex.estimated1RM || 0) };
    })
    .sort((a, b) => a.date.localeCompare(b.date))
    .filter(p => p.value > 0);

  let sc = 0;
  for (let i = pts.length - 1; i >= 1; i--) { if (pts[i].value === pts[i - 1].value) sc++; else break; }
  const last3 = pts.slice(-3);
  const volTrendDown = last3.length === 3 && last3[2].value < last3[0].value;
  if (sc >= 2) { banner.textContent = 'Stesso valore per ' + (sc + 1) + ' sedute consecutive.'; banner.style.display = ''; }
  else if (volTrendDown && metric === 'volume') { banner.textContent = 'Volume inferiore a due sedute fa.'; banner.style.display = ''; }
  else banner.style.display = 'none';

  const allEx = State.sessions.map(s => aggregateSessionExercise(s, abbr)).filter(Boolean);
  const maxE1RM = allEx.length ? Math.max(...allEx.map(e => e.estimated1RM || 0)) : 0;
  const totVol = allEx.reduce((a, e) => a + (e.volume || 0), 0);

  // Frequenza: sessioni/settimana sull'arco di vita dell'esercizio
  const exDates = State.sessions.filter(s => s.exercises.some(e => e.abbr === abbr)).map(s => s.date).sort();
  let freq = '';
  if (exDates.length >= 2) {
    const spanDays = (new Date(exDates[exDates.length - 1] + 'T12:00:00') - new Date(exDates[0] + 'T12:00:00')) / 86400000;
    freq = (exDates.length / Math.max(1, spanDays / 7)).toFixed(1);
  }

  const unit = metric === 'volume' ? 'kg·rip.' : 'kg';
  bigEl.innerHTML = pts.length ? trendBigHtml(pts, unit)
    : allEx.length+` ${allEx.length===1?'seduta':'sedute'} ${glyph('down')}`;

  const tonTot = fmtTon(totVol);
  showGrid([
    ...(maxE1RM > 0 ? [{ label: '1RM stimato', val: fmtKg(maxE1RM), u: 'kg' }] : []),
    { label: 'sessioni', val: allEx.length, u: '' },
    ...(totVol > 0 ? [{ label: 'volume totale', val: tonTot.v.replace('.',','), u: tonTot.u }] : []),
    ...(freq ? [{ label: 'frequenza', val: freq.replace('.',','), u: '/sett.' }] : []),
  ]);

  if (pts.length < 2) {
    const noWeight = pts.length === 0 && allEx.length > 0;
    empty.innerHTML = `<div class="empty-state">
      <div class="es-mark">·</div>
      <div class="es-title">${pts.length === 1 ? 'Una seduta registrata' : noWeight ? 'Nessun peso registrato' : 'Nessuna sessione'}</div>
      <div class="es-body">${pts.length === 1 ? 'Il grafico comparirà alla prossima seduta.' : noWeight ? `Per visualizzare il grafico di ${escapeHTML(abbr)}, indica il carico dopo <code>@</code>.` : 'con questo esercizio.'}</div>
    </div>`;
    chartWrap.style.display = 'none'; return;
  }
  empty.innerHTML = ''; chartWrap.style.display = '';
  const tooltipUnit = ' ' + unit;
  renderSVGChart(chartWrap, pts, colorForAbbr(abbr), tooltipUnit);
}

/* ───────────────────────────────────────────────────────────────────
   13. Glossario
   ─────────────────────────────────────────────────────────────────── */
function chipHtml(abbr, m, peso, assegnato) {
  const cls = 'mchip' + (assegnato ? (peso === 1 ? ' full' : ' half') : '');
  const label = escapeHTML(m) + (assegnato && peso !== 1 ? ' <span class="mchip-w">' + escapeHTML(fmtPeso(peso)) + '</span>' : '');
  return `<button class="${cls}" type="button" data-act="cycle" data-abbr="${escapeHTML(abbr)}" data-m="${escapeHTML(m)}">${label}</button>`;
}

function renderGlossario() {
  const known = new Set([...Object.keys(State.glossary), ...Object.keys(State.muscleGroups),
                         ...State.sessions.flatMap(s => s.exercises.map(e => e.abbr))]);
  const sorted = [...known].sort();
  const el = document.getElementById('glossarioContent');
  if (!sorted.length) {
    el.innerHTML = `<div class="empty-state" style="padding:32px 20px">
      <div class="es-mark">∅</div>
      <div class="es-title">Nessuna abbreviazione</div>
      <div class="es-body">Qui troverai le sigle del diario. Puoi aggiungerle anche a mano.</div>
    </div>`;
    return;
  }
  const fuori = sorted.filter(a => Object.keys(State.muscleGroups[a] || {}).some(m => MUSCOLI.indexOf(m) < 0));
  const banner = fuori.length ? `<div class="gl-banner">
      <strong>vecchio formato gruppi</strong>
      ${fuori.length} ${fuori.length === 1 ? 'sigla usa' : 'sigle usano'} gruppi generici
      (${fuori.map(a => escapeHTML(Object.keys(State.muscleGroups[a]).join('/'))).filter((v, i, arr) => arr.indexOf(v) === i).slice(0, 4).join(', ')}).
      Tocca il chip finché sparisce, poi scegli i muscoli precisi: il conteggio SFA
      distingue per esempio bicipiti da tricipiti, che nel vecchio formato erano entrambi «braccia».
    </div>` : '';
  el.innerHTML = banner + sorted.map(abbr => {
    const map = State.muscleGroups[abbr] || {};
    const assegnati = Object.keys(map).filter(m => map[m] > 0)
      .sort((a, b) => map[b] - map[a] || a.localeCompare(b));
    const aperto = State.palette === abbr;
    const restanti = MUSCOLI.filter(m => !(map[m] > 0));
    const sugg = assegnati.length ? null : suggerisci(abbr);
    const a = escapeHTML(abbr), invOn = isInv(abbr), tara = taraDi(abbr), st = tara ? null : suggTara(abbr);
    const flags = (invOn ? '<span class="gl-flag">@ = ripetizioni</span>' : '')
                + (tara ? `<span class="gl-flag">tara ${escapeHTML(tara)} kg</span>` : '');
    const opts = `<div class="gl-opts">
      <button class="mchip opt${invOn ? ' on' : ''}" type="button" data-act="inv" data-abbr="${a}" aria-pressed="${invOn}">@ = ripetizioni</button>
      <label class="gl-tara">tara <input class="gl-tara-in" type="number" inputmode="decimal" min="0" step="1" data-abbr="${a}" value="${tara || ''}" placeholder="0"> kg</label>
      ${st ? `<button class="mchip sugg" type="button" data-act="tara" data-v="${st}" data-abbr="${a}">usa ${st} kg</button>` : ''}
      <span class="gl-opts-hint"><b>@ = ripetizioni</b>: per gli esercizi che scrivi come <code>1@12</code> (una serie da 12).
        <b>Tara</b>: chili che fanno parte del carico ma non sono nel numero che segni — il corpo, il bilanciere, la slitta.</span>
    </div>`;
    return `<div class="glossary-row">
      <span class="gl-abbr">${escapeHTML(abbr)}</span>
      <input class="gl-name" type="text" placeholder="nome esteso…" data-abbr="${escapeHTML(abbr)}" value="${escapeHTML(State.glossary[abbr] || '')}">
    </div>
    <div class="gl-muscles">
      ${assegnati.map(m => chipHtml(abbr, m, map[m], true)).join('')}
      <button class="mchip add${aperto ? ' open' : ''}" type="button" data-act="palette" data-abbr="${escapeHTML(abbr)}" aria-expanded="${aperto}">${aperto ? 'chiudi' : '+'}</button>
      ${assegnati.length ? '' : (sugg
        ? `<button class="mchip sugg" type="button" data-act="sugg" data-abbr="${escapeHTML(abbr)}">usa ${escapeHTML(muscleMapLabel(sugg))}</button>`
        : '<span class="gl-nomusc">non conta negli SFA</span>')}
      ${flags}
    </div>
    ${aperto ? `<div class="gl-palette">${restanti.map(m => chipHtml(abbr, m, 0, false)).join('')}</div>${opts}` : ''}`;
  }).join('');
  document.querySelectorAll('.gl-name').forEach(input => {
    input.addEventListener('change', handleGlossaryInputUpdate);
  });
  // La tara si salva mentre la scrivi e non ridisegna la lista: un ridisegno a
  // metà gesto farebbe perdere il tocco sul controllo successivo.
  document.querySelectorAll('.gl-tara-in').forEach(input => {
    input.addEventListener('input', e => {
      if (_datasetBusy) return;
      setExOpt(e.target.dataset.abbr, 'tara', parseFloat(String(e.target.value).replace(',', '.')));
      persistExOptsDebounced();
    });
  });
  if (_datasetBusy) setDatasetBusy(true);
}

// spento → 1 (primario) → 0,5 (secondario) → spento
function handleMuscleCycle(abbr, m) {
  const map = State.muscleGroups[abbr] || (State.muscleGroups[abbr] = {});
  const cur = map[m] || 0;
  if (cur === 0) map[m] = 1;
  else if (cur === 1) map[m] = 0.5;
  else delete map[m];
  if (!Object.keys(map).length) delete State.muscleGroups[abbr];
  persistMuscleGroupsDebounced();
  renderGlossario();
}

function handleGlossaryInputUpdate(e) {
  const abbr = e.target.dataset.abbr;
  if (_datasetBusy) {
    e.target.value = State.glossary[abbr] || '';
    showToast('Operazione già in corso');
    return;
  }
  const name = e.target.value.trim();
  if (name) State.glossary[abbr] = name; else delete State.glossary[abbr];
  persistGlossaryDebounced();
  // un nome come "Trazioni" o "Iperestensioni" porta una tara suggerita
  applyExOptsDetection();
}

function updateQaHint() {
  const abbr = document.getElementById('qaAbbr').value.trim().toUpperCase();
  const hintEl = document.getElementById('qaHint');
  if (!abbr) { hintEl.style.display = 'none'; return; }
  const targetDate = _activeDate || todayStr();
  const prev = State.sessions.find(s => s.date < targetDate && s.exercises.some(e => e.abbr === abbr));
  if (!prev) { hintEl.style.display = 'none'; return; }
  const ex = aggregateSessionExercise(prev, abbr);
  const segs = ex.segments.map(sg => sg.count + '×' + sg.reps + (sg.weight ? '@' + sg.weight : '')).join(' + ');
  hintEl.innerHTML = `<b>${escapeHTML(abbr)}</b> · ${fmtDateChart(prev.date)}<span>${segs}</span>`;
  hintEl.style.display = '';
}

function handleAddGlossaryEntry() {
  if (datasetMutationBlocked()) return;
  const abbrEl = document.getElementById('glNewAbbr'), nameEl = document.getElementById('glNewName');
  const abbr = abbrEl.value.trim().toUpperCase(), name = nameEl.value.trim();
  if (!abbr) { abbrEl.focus(); return; }
  // stesso charset del parser e del formato file (## [A-Z]{1,6} = …):
  // altrimenti la voce si perderebbe in silenzio al re-import
  if (!/^[A-Z]{1,6}$/.test(abbr)) { showToast('Abbreviazione: solo lettere A–Z'); abbrEl.focus(); return; }
  if (name) State.glossary[abbr] = name; else State.glossary[abbr] = State.glossary[abbr] || '';
  abbrEl.value = ''; nameEl.value = '';
  persistGlossary(); renderGlossario();
  setTimeout(() => { const m = [...document.querySelectorAll('.gl-name')].find(i => i.dataset.abbr === abbr); if (m) m.focus(); }, 50);
}

/* ───────────────────────────────────────────────────────────────────
   15. SFA per muscolo (Andamento)
   La fascia allinea gli obiettivi settimanali. Il dettaglio mostra
   la stima, il suo intervallo e il contributo delle singole sedute.
   ─────────────────────────────────────────────────────────────────── */
function sfaWindow(giorni, today) {
  // Le date del diario sono giorni di calendario. L'aritmetica su ISO evita le differenze di fuso e i cambi d’ora.
  const giornoMs = 86400000;
  const oggi = Date.parse(today);
  const cutoff = new Date(oggi - (giorni - 1) * giornoMs).toISOString().slice(0, 10);
  const sessions = [];
  for (const s of State.sessions) {
    if (s.date < cutoff) break;
    if (s.date <= today && s.exercises?.length) sessions.push(s);
  }
  // Lo storico breve conta solo per il periodo coperto. Una pausa dentro la finestra conta per intero.
  const prima = State.sessions.at(-1)?.date;
  const giorniCoperti = prima ? Math.min(giorni, (oggi - Date.parse(prima)) / giornoMs + 1) : giorni;
  return { sessions, settimane: Math.max(1, giorniCoperti / 7) };
}


let sfaView = null;
const pct = value => Math.min(100, Math.max(0, value)) + '%';

function readout(group) {
  const [lo, hi] = group.obiettivo;
  const n = group.v[1];
  const dir = n < lo ? -1 : n > hi ? 1 : 0;
  const delta = Math.max(0, lo - n, n - hi);
  const diff = delta < .05 ? ' < 0,1' : ' di ' + fmtSfa(delta);
  const status = dir < 0 ? 'Sotto' + diff : dir > 0 ? 'Sopra' + diff : 'In zona';
  return { n, lo, hi, dir, status };
}

function estimateRange(group) {
  const {lo, hi, n} = readout(group);
  const [a,,b] = group.v;
  const pos = value => pct(100 * value / sfaView.max);
  const range = fmtSfa(a) === fmtSfa(b) ? fmtSfa(a) : fmtSfa(a) + '–' + fmtSfa(b);
  return `<div class="estimate" aria-hidden="true"><div class="rail"></div>
    <i class="targetBand" style="left:${pos(lo)};width:${pos(hi-lo)}"></i>
    <i class="uncertainty" style="left:${pos(a)};width:${pos(b-a)}"></i>
    <i class="midpoint" style="left:${pos(n)}"></i></div>
    <div class="estimateKey"><span>Obiettivo ${lo}–${hi}</span><span>Stima ${range}</span></div>`;
}

function renderSFA() {
  const el = byId('muscleVolumeSection');
  if (!el) return;
  if (!State.sessions.length) { el.innerHTML = ''; sfaView = null; return; }
  const period = parseInt(byId('sfaRangeSel')?.value || '7',10);
  const {sessions, settimane} = sfaWindow(period,todayStr());
  const r = SFA.forSessions(sessions, State.muscleGroups, {tara:taraDi});
  // Una sigla senza mappatura non è una stima di zero. Conserviamo anche i gruppi storici.
  const ids = new Set([...GRUPPI_SFA.map(g => g.id),...Object.keys(r.tot)]);
  const groups = [...ids].map(id => ({
    id, ...gruppoInfo(id), v:(r.tot[id] || [0,0,0]).map(n => n/settimane)
  }));
  const max = Math.max(SFA.SCALA_MIN, ...groups.map(g=>Math.ceil(g.v[2]/4)*4));
  sfaView = {r, groups, sessions, settimane, period, max};
  const options = [7,30,90].map(t=>`<option value="${t}g"${t===period?' selected':''}>${t} giorni${t===7?'':' · media settimanale'}</option>`).join('');
  const subtitle = settimane > 1 ? 'media su '+fmtSfa(settimane)+' sett.' : 'tutti gli esercizi';
  const header = `<div class="groupTitle"><h3>SFA</h3><span>${subtitle}</span>
    <label class="period">${period} giorni ${glyph('down')}<select id="sfaRangeSel" aria-label="Periodo SFA">${options}</select></label></div>`;
  const unmapped = r.nonMappati.length ? `<button class="unassigned" data-action="open-nomi-link">Assegna i muscoli a ${r.nonMappati.map(escapeHTML).join(', ')} ›</button>` : '';
  if (!Object.keys(r.tot).length) {
    el.innerHTML = header + '<p class="muscle-hint">'+(sessions.length ? 'Servono i gruppi muscolari per calcolare gli SFA.' : 'Nessuna seduta nel periodo.')+'</p>'+unmapped;
    return;
  }
  // Il centro di ogni riga coincide con il centro del suo obiettivo. Un'unica scala per tutti gli scarti.
  const extent = Math.max(7,...groups.map(g=>Math.ceil(Math.abs(g.v[1]-(g.obiettivo[0]+g.obiettivo[1])/2)+.55)));
  const rows = groups.map(g=>{
    const {n,lo,hi,dir,status} = readout(g);
    const x = 50 + (n-(lo+hi)/2)/extent*50;
    const start = 50 - (hi-lo)*25/extent, end = 100-start;
    const gap = dir<0 ? start-x : dir>0 ? x-end : 0;
    const label = g.id==='posteriore' ? 'Femorali e glutei' : g.label;
    const high = r.picco[g.id] > 10;
    const desc = `${label}, ${fmtSfa(n)} SFA a settimana. Obiettivo da ${lo} a ${hi}. ${status}.${high?' Oltre 10 in una seduta.':''}`;
    return `<button class="muscle${dir?'':' in'}" data-group="${escapeHTML(g.id)}" aria-label="${escapeHTML(desc)}" title="${escapeHTML(desc)}">
      <span class="name${high?' peak':''}">${g.id==='posteriore'?'Femorali<br>e glutei':escapeHTML(label)}</span>
      <span class="chartCell" aria-hidden="true"><span class="ruler" style="--x:${pct(x)};--from:${pct(start)};--to:${pct(end)}">
        <i class="ribbon"></i><i class="guide"></i><i class="dist" style="left:${pct(dir===1?end:x)};width:${pct(gap)}"></i><i class="dot"></i>
      </span></span><span class="sfa-num">${fmtSfa(n)}</span><span class="bounds">${lo}–${hi}</span>
    </button>`;
  }).join('');
  el.innerHTML = `<section class="sfaview">${header}
    <div class="axis"><span>Gruppo</span><span class="scale split"><i>Sotto</i><i>In zona</i><i>Sopra</i></span><span>Stima</span><span>Obiettivo</span></div>
    <div>${rows}</div><div class="fineprint"><span>${sessions.length} ${sessions.length===1?'seduta':'sedute'}</span>
    <button data-confidence>Confidenza ${Math.round(r.confidenza*100)}% ${glyph('help')}</button></div>${unmapped}</section>`;
}

function showGroup(id) {
  const {groups,sessions,r,period,settimane} = sfaView;
  const g = groups.find(g=>g.id===id);
  if (!g) return;
  const {n,dir,status} = readout(g);
  const rows = sessions.map(session=>{
    const parts = SFA.sessionRows(session.exercises,State.muscleGroups,taraDi);
    const codes = new Set();
    let value = 0;
    parts.forEach((row,i)=>{
      const share = row.perGroup[id]?.[1] || 0;
      if (share>0) {value+=share; codes.add(session.exercises[i].abbr)}
    });
    if (!value) return '';
    return `<button class="contrib" data-session="${session.date}" data-source="${escapeHTML(id)}"><span>${fmtDateChart(session.date)}</span><b>${[...codes].map(escapeHTML).join(' · ')}</b><span>${fmtSfa(value)}</span></button>`;
  }).join('');
  openSheet('detail',g.id==='posteriore'?'Femorali e glutei':g.label,
    `<div class="groupSummary${dir?' outside':''}"><strong>${fmtSfa(n)}</strong><span>SFA / sett.</span><b>${escapeHTML(status)}</b></div>
      ${estimateRange(g)}
      ${r.picco[id]>10?`<p class="limit">Picco di ${fmtSfa(r.picco[id])} SFA in una sola seduta.</p>`:''}
      <div class="contribTitle">SFA per seduta · ${period} giorni</div>
      ${rows || '<p>Nessun contributo nel periodo.</p>'}
      <p class="explain">${settimane>1?'In alto vedi la media settimanale. ':''}L’intervallo di stima dipende dalle ripetizioni che potevano restare nelle serie senza <b>!</b></p>`);
}

/* ───────────────────────────────────────────────────────────────────
   15b. Scheda di allenamento — Opzione 1 (4 dicembre 2026)
   Anteriore/Posteriore con Mazzo da 4 Carte (FNLP): 1 spinta libera per
   seduta, IPM Re #1 in Anteriore A, CC in Anteriore B, LM neutra in
   Posteriore B, DIPS e TR opzionali skill nei soli giorni Verdi.
   ─────────────────────────────────────────────────────────────────── */
// Ogni riga indica sigla, esercizio, serie, ripetizioni, carico, recupero e nota.
const SCHEDA = [
  { nome: 'Anteriore A', durata: '42–46 min · Resiliente 🟡/🟢', righe: [
    ["IPM", "Panca inclinata con manubri", 4, "8–12", "32 kg (16+16)", "2′30″", "Re #1 da fresco (panca 30°). In Verde: prime 3 serie a 1–2 RIR, 4ª !. In Giallo: 2–3 RIR su tutte, senza !. A 12–12–12–12 passa a 36 kg (18+18). Nei soli giorni Verdi, se vuoi allenare la skill DIPS (2×6–8 a 2 RIR dopo LP, senza !), scala IPM a 3 e PDT a 2 serie."],
    ["LP", "Leg press", 3, "10–12", "130–135 kg", "2′30″", "Discesa profonda senza staccare il bacino."],
    ["AL", "Alzate laterali al cavo basso", 3, "12–20", "10 kg", "1′30″", "Peso del pacco."],
    ["PDT", "Pushdown ai cavi", 3, "10–15", "45 kg", "1′30″", "Gomiti fermi ai fianchi."],
    ["CRZ", "Crunch al cavo o con disco", 3, "10–15", "Da tarare", "1′30″", "Usa CRZ (addome), non CR: con CR il numero dopo @ verrebbe letto come ripetizioni."],
  ] },
  { nome: 'Posteriore A', durata: '46–48 min · Pesante 🟢', righe: [
    ["RDL", "Stacco rumeno", 3, "8–10", "55–60 kg", "3′", "Solo giorni Verdi, 1–2 RIR senza !. +5 kg quando chiudi 10–10–10 pulito. Fascette oltre 75 kg."],
    ["LM", "Lat machine avanti", 3, "8–12", "50 kg", "2′30″", "Presa prona larga. A 12–12–12 passa a 55 kg."],
    ["TBR", "Rematore T-bar", 2, "8–12", "32,5 kg", "2′30″", "Gomiti a 45–60° dal busto."],
    ["PS", "Panca Scott con barra EZ", 3, "8–12", "10–12,5 kg dischi", "1′30″", "Più gli 8 kg della barra. Discesa lenta e completa."],
    ["BR", "Butterfly reverse", 2, "12–20", "20 kg", "1′30″", "Spalle basse."],
    ["POLP", "Calf a gamba tesa", 3, "10–15", "35 kg", "1′30″", "Fermo di 1,5–2 secondi in basso."],
  ] },
  { nome: 'Anteriore B', durata: '45–48 min · Pesante 🟢', righe: [
    ["SQ", "Squat con bilanciere", 3, "6–8", "65 kg", "3′", "Solo giorni Verdi, 1–2 RIR senza ! (mai 3×12!). Pin di sicurezza. A 8–8–8 passa a 67,5 kg."],
    ["OHP", "Spinte con manubri su panca 75–80°", 3, "8–12", "24 kg (12+12)", "2′30″", "Schiena appoggiata, 1–2 RIR senza !. A 12–12–12 passa a 28 kg (14+14)."],
    ["LE", "Leg extension", 2, "10–15", "50 kg", "1′30″", "Pausa per l’upper tra OHP e CC."],
    ["CC", "Croci ai cavi", 3, "10–15", "30–40 kg", "1′30″", "Petto puro in allungamento, zero fatica su spalle e tricipiti già usati in OHP."],
    ["AL", "Alzate laterali al cavo basso", 3, "12–20", "10 kg", "1′30″", "Peso del pacco."],
    ["FP", "French press su inclinata", 2, "8–12", "18 kg totali", "1′30″", "Panca a 30–45°, barra dietro la testa."],
  ] },
  { nome: 'Posteriore B', durata: '42–45 min · Resiliente 🟡/🟢', righe: [
    ["LM", "Lat machine presa neutra / triangolo", 3, "8–12", "50 kg", "2′30″", "Zero carico lombare. Nei soli giorni Verdi, se vuoi allenare la skill TR, fai prima 2 serie pulite di TR (2 RIR) e poi 2 serie di LM (17 serie totali con questa variante)."],
    ["LC", "Leg curl prono", 3, "10–15", "25–30 kg", "1′45″", "Bacino sul cuscino. Dopo l’ultima serie puoi aggiungere 2–3 parziali."],
    ["HE", "Hyperextension 45°", 2, "10–15", "15 kg di zavorra", "1′30″", "Cuscino sotto le creste iliache, dorso morbido: tira di glutei e femorali."],
    ["RS", "Rematore seduto", 2, "8–12", "40 kg", "2′30″", "Schiena scarica."],
    ["BC", "Curl con manubri su inclinata", 2, "8–12", "18–20 kg totali", "1′30″", "Panca a 45–60°, gomiti dietro il busto."],
    ["BR", "Butterfly reverse", 2, "12–20", "20 kg", "1′30″", ""],
    ["POLP", "Calf a gamba tesa", 2, "10–15", "35 kg", "1′30″", "Fermo in basso."],
  ] },
];

// Fondamentali: si chiudono a 1–2 ripetizioni dal limite, senza "!".
const SCHEDA_FONDAMENTALI = ['SQ', 'RDL', 'OHP', 'BP', 'DIPS', 'TR'];

function planControls() {
  const plan = SCHEDA[viewedPlan], active = activePlan();
  const counts = sessionCounts(logLines.map(l=>l.item).filter(x=>x?.type==='exercise'));
  const total = plan.righe.reduce((n,r)=>n+r[2],0);
  const done = plan.righe.reduce((n,r)=>n+Math.min(counts.get(r[0])||0,r[2]),0);
  const chosen = active === viewedPlan;
  const use = chosen ? `<button class="inUse" data-goto="log">${glyph('check')} ${_activeDate===todayStr()?'Oggi':fmtDateChart(_activeDate)}</button>` :
    `<button class="use" data-plan="${viewedPlan}">${!_activeDate||_activeDate===todayStr()?'Usa oggi':'Usa il '+fmtDateChart(_activeDate)}</button>`;
  const rows = plan.righe.map(([code,name,goal,reps,kg],index)=>{
    const n = counts.get(code) || 0;
    const load = kg.split(' kg')[0];
    const label = load===kg ? '–' : load+' <small>kg</small>';
    const short = name.replace(' con manubri','').replace(' / triangolo','');
    return `<button class="planRow ${n>=goal?'allDone':n?'partDone':''}" data-prepare="${index}" aria-label="Prepara ${code}, ${n} di ${goal} serie">
      <span class="planSig">${code}${strokes(n,goal)}</span>
      <span class="planNm">${escapeHTML(short)}<small>${goal} × ${reps} rip.</small></span>
      <span class="planKg">${label}</span>${glyph(n>=goal?'check':'arrow')}</button>`;
  }).join('');
  const others = SCHEDA.map((p,i)=> i===viewedPlan?'':`<button class="closed" data-view="${i}">
    <span>${p.nome}<small>${p.righe.map(r=>r[0]).join(' · ')}</small></span>
    <i>${active===i?'In uso':p.durata.split(' · ')[0]}</i>${glyph('right')}</button>`).join('');
  return `<div class="opened"><div class="planTop"><div><h3>${plan.nome}</h3>
    <span>${chosen||done?done+' di ':''}${total} serie · ${plan.durata.split(' · ')[0]}</span></div>${use}</div>${rows}</div>
    ${others}<button class="under" data-sheet="exercise">＋ Fuori scheda</button>`;
}

function renderScheda() {
  const host = document.getElementById('skSedute');
  const totals = SCHEDA.map(s => s.righe.reduce((sum, row) => sum + row[2], 0));
  const serie = totals.reduce((sum, n) => sum + n, 0);
  document.getElementById('skMeta').textContent = SCHEDA.length+' sedute · '+serie+' serie';
  host.innerHTML = planControls() + `<details class="sk-fold"><summary>Carichi, recuperi e note</summary><p class="sk-meta">Chiudi tutte e 4 le carte prima di aprire un nuovo giro (${serie} serie di base per giro). Gioca le carte Pesanti (SQ, RDL) solo nei giorni Verdi; scegli le Resilienti (Ant A, Post B) nei giorni Gialli. Lascia sempre almeno 48 ore tra SQ e RDL.</p>`
    + SCHEDA.map((s, i) => `<details class="sk-session"${i === viewedPlan ? ' open' : ''}>
      <summary class="sk-head"><strong>${escapeHTML(s.nome)}</strong><span>${totals[i]} serie · ${escapeHTML(s.durata)}</span></summary>
      ${s.righe.map(([sigla, nome, serie, rip, carico, recupero, nota]) => `<div class="sk-ex">
        <b class="sk-s">${escapeHTML(sigla)}</b><b class="sk-name">${escapeHTML(nome)}</b>
        <span class="sk-sr">${serie} × ${escapeHTML(rip)}</span>
        <span class="sk-c">${escapeHTML(carico)} · rec. ${escapeHTML(recupero)}</span>
        ${nota ? `<div class="sk-n">${escapeHTML(nota)}</div>` : ''}
      </div>`).join('')}
    </details>`).join('')
    + `</details><details class="help sk-fold"><summary>Semaforo, progressione e riscaldamento</summary><div class="help-body">
      <div><b>Fondamentali</b> (${SCHEDA_FONDAMENTALI.join(', ')}): tutte le serie a 1–2 ripetizioni dal limite, senza <code>!</code>. Per il set migliore l’app presume 2 ripetizioni di margine se nella seduta compare almeno un cedimento marcato, altrimenti 3.</div>
      <div><b>Tutto il resto</b>: prime serie a 1–2 dal limite, <code>!</code> sull’ultima solo nei giorni Verdi. Nei giorni Gialli tieni 2–3 RIR su tutto (zero <code>!</code>) ed evita la trappola SFA.</div>
      <div><b>Semaforo 🟢 / 🟡 / 🔴</b>: 🟢 giorno libero con almeno 7 h di sonno o mattina pre-notte ben dormita (10:30–12:30, pasto, 5–8′ di riscaldamento e musica). 🟡 giorno libero con 5–6,5 h di sonno o smonto da una notte con almeno 5 h di sonno (seduta 14:30–17:00). Scegli una carta Resiliente a 2–3 RIR, con eventuale Cluster <code>4+20″+4</code>. 🔴 tra due notti, ambulatorio più notte o smonto da doppietta → riposo (valvola: max 25′ solo macchine a 2–3 RIR, zero <code>!</code>).</div>
      <div><b>Progressione</b>: stesso carico su tutte le serie. Quando tutte arrivano al tetto del range, alla seduta dopo sali: 2,5 kg su bilanciere, EZ e zavorre, il manubrio successivo, 5 kg su pressa, stacco rumeno e macchine.</div>
      <div><b>Riscaldamento</b>: sul primo esercizio 8 ripetizioni al 50%, 4 al 70% e 2 all’85% (se 2@85% sale lenta, scala −5/10% il carico); sugli altri multiarticolari una serie da 5 al 70%. Puoi omettere le serie di riscaldamento dal diario.</div>
      <div><b>Salva-catena</b>: giornata storta? Fai i primi due esercizi della seduta in 22 minuti ed esci. Conta come seduta.</div>
    </div></details>`;
}

/* ───────────────────────────────────────────────────────────────────
   17. Swipe between tabs
   ─────────────────────────────────────────────────────────────────── */
const TABS = ['log', 'scheda', 'storico', 'trend'];   // stesso ordine della tabbar
function setupSwipeGesture() {
  let touchStartX = 0, touchStartY = 0, touchStartTime = 0;
  document.addEventListener('touchstart', e => {
    if (_fileMenuOpen || e.target.closest('input,textarea,select,dialog,.heat,.date-nav,svg,.freetext')) {
      touchStartX = null; return;
    }
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
    touchStartTime = Date.now();
  }, {passive: true});
  document.addEventListener('touchend', e => {
    if (touchStartX === null) return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    const dy = e.changedTouches[0].clientY - touchStartY;
    const dt = Date.now() - touchStartTime;
    // Richiede anche direzione nettamente orizzontale: evita il cambio tab
    // su uno scroll diagonale (flick verticale con deriva laterale).
    if (Math.abs(dx) < 70 || Math.abs(dy) > 60 || Math.abs(dx) < Math.abs(dy) * 1.5 || dt > 500) return;
    const idx = TABS.indexOf(State.currentTab);
    if (dx < 0 && idx < TABS.length - 1) handleTabSwitch(TABS[idx + 1]);
    if (dx > 0 && idx > 0) handleTabSwitch(TABS[idx - 1]);
  }, {passive: true});
}

function setupMineral() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(planStorageKey));
    if (saved?.date === todayStr() && Number.isInteger(saved.index) && SCHEDA[saved.index]) plansByDate.set(saved.date,saved.index);
  } catch { /* Una preferenza assente o illeggibile non deve bloccare l'avvio. */ }
  const sheet = byId('sheet');
  byId('closeSheet').addEventListener('click', closeSheet);
  sheet.addEventListener('click', e => {
    if (e.target === sheet && e.clientY < sheet.getBoundingClientRect().top) closeSheet();
  });
  byId('goToday').addEventListener('click', () => {
    byId('logDateInput').value = todayStr();
    handleLogDateChange();
    closeSheet();
  });
  byId('logDateInput').addEventListener('change',closeSheet);
  byId('exerciseQuery').addEventListener('input',renderExerciseChoices);
  byId('undoLog').addEventListener('click',undoEdit);
  byId('restTimer').addEventListener('click', () => {
    if (_restStart) stopRestTimer(); else startRestTimer(inputCode());
  });
  const input = byId('logInput');
  input.addEventListener('scroll', () => {
    byId('mirror').style.transform = 'translateY(-' + input.scrollTop + 'px)';
  },{passive:true});
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(alignNotes).observe(byId('editor'));
  document.fonts?.ready.then(alignNotes);
  for (const id of ['qaAbbr','qaReps','qaWeight']) {
    const field = byId(id);
    field.addEventListener('focus',()=>field.select());
    if (id!=='qaReps') field.addEventListener('input',updateComposer);
  }
  byId('qaAbbr').addEventListener('keydown',e=>{
    if (e.key==='Enter') {e.preventDefault();byId('qaReps').focus()}
  });
  document.addEventListener('click',e=>{
    const btn = e.target.closest('button');
    if (!btn) return;
    const d = btn.dataset;
    if (d.sheet) {
      const titles = {recap:byId('summaryTitle').textContent,syntax:'Scrivere nel diario',exercise:'Scegli esercizio',date:'Data della seduta'};
      return openSheet(d.sheet,titles[d.sheet]);
    }
    if (d.goto) return handleTabSwitch(d.goto);
    if (d.view !== undefined) {
      viewedPlan = Number(d.view);
      renderScheda();
      byId('scroller').scrollTop = 0;
      return;
    }
    if (d.plan !== undefined || d.prepare !== undefined) {
      const index = d.plan !== undefined ? Number(d.plan) : viewedPlan;
      rememberPlan(_activeDate,index);
      let code = '';
      if (index>=0) {
        const rows = SCHEDA[index].righe;
        const counts = sessionCounts(logLines.map(l=>l.item).filter(x=>x?.type==='exercise'));
        const row = d.prepare !== undefined ? rows[+d.prepare] : rows.find(r=>(counts.get(r[0])||0)<r[2]);
        code = row?.[0] || '';
      }
      handleTabSwitch('log');
      prepareExercise(code);
      return;
    }
    if (d.recall !== undefined) {
      const item = logLines[+d.recall]?.item;
      if (item?.type==='exercise') prepareExercise(item.abbr,item.segments.at(-1));
      return;
    }
    if (d.free !== undefined || d.code) {
      closeSheet();
      if (State.currentTab!=='log') handleTabSwitch('log');
      prepareExercise(d.code || '');
      if (!d.code) byId('qaAbbr').focus();
      return;
    }
    if (d.group) return showGroup(d.group);
    if (d.session) return viewSession(d.session,d.source);
    if (d.reuse) {
      const ex = getSessByDate().get(d.reuse)?.exercises[+d.item];
      if (!ex) return;
      handleTabSwitch('log');
      prepareExercise(ex.abbr, ex.segments.at(-1));
      return;
    }
    if (d.edit) {closeSheet();handleEditSession(d.edit);return}
    if (d.action==='open-nomi-link') {closeSheet(); handleTabSwitch('storico'); toggleNomi(true); return}
    if (d.confidence !== undefined && sfaView) {
      const {r,period} = sfaView;
      return openSheet('detail','Confidenza',`<div class="groupSummary"><strong>${Math.round(100*r.confidenza)}%</strong> negli ultimi ${period} giorni</div>
        <p>Questa quota di SFA viene da blocchi in cui hai segnato almeno una serie a cedimento con <b>!</b></p>
        <p>Per le altre serie il diario stima quante ripetizioni ti restavano. Tocca un gruppo per vedere l’intervallo di stima e le singole sedute.</p>
        <p>${r.scritti} serie registrate · ${fmtSfa(r.credito)} SFA complessivi. Una serie può contribuire a più gruppi.</p>`);
    }
  });
  let lastWidth=window.innerWidth;
  function fitViewport() {
    const view = window.visualViewport;
    const keyboard = view && view.scale===1 && view.height < window.innerHeight - 60;
    document.documentElement.classList.toggle('keyboard',!!keyboard);
    if (keyboard) document.documentElement.style.setProperty('--available',view.height+'px');
    else document.documentElement.style.removeProperty('--available');
    if (lastWidth!==window.innerWidth) {lastWidth=window.innerWidth;renderHero()}
  }
  window.visualViewport?.addEventListener('resize',fitViewport);
  window.addEventListener('resize',fitViewport);
}

/* ───────────────────────────────────────────────────────────────────
   18b. Guarigione tastiera iOS
   Anche con overflow:hidden, WebKit può traslare il documento per
   mostrare il campo a fuoco e — bug noto — lasciarlo traslato alla
   chiusura della tastiera (l'app resta "alzata"). Qui il documento
   deve stare SEMPRE a scroll 0: appena la tastiera si chiude, o dopo
   un blur senza nuovo focus, si riallinea.
   ─────────────────────────────────────────────────────────────────── */
function healDocumentScroll() {
  if (window.scrollY !== 0 || document.documentElement.scrollTop !== 0) {
    window.scrollTo(0, 0);
  }
}

function setupKeyboardHeal() {
  const vv = window.visualViewport;
  if (vv) {
    let wasOpen = false;
    vv.addEventListener('resize', () => {
      const open = vv.height < window.innerHeight - 60;
      if (wasOpen && !open) requestAnimationFrame(healDocumentScroll);
      wasOpen = open;
    });
  }
  document.addEventListener('focusout', () => {
    // Aspetta l'eventuale focus successivo (es. reps → kg nel quick-add):
    // si riallinea solo se la tastiera è davvero andata via.
    setTimeout(() => {
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) return;
      healDocumentScroll();
    }, 400);
  });
}

/* ───────────────────────────────────────────────────────────────────
   19. Init
   ─────────────────────────────────────────────────────────────────── */
function attachGlobalListeners() {
  window.addEventListener('storage', event => {
    if (event.key === RECOVERY_KEY || event.key?.startsWith(RECOVERY_PREFIX)) _recoveryJournal = null;
  });
  document.getElementById('btnFileMenu').addEventListener('click', () => toggleFileMenu());
  document.getElementById('fileMenuBackdrop').addEventListener('click', () => toggleFileMenu(false));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && _fileMenuOpen) toggleFileMenu(false); });
  document.getElementById('fileMenu').addEventListener('click', e => {
    const item = e.target.closest('.fm-item');
    if (!item) return;
    toggleFileMenu(false);
    const fm = item.dataset.fm;
    // Tutto sincrono: il click deve restare un gesture valido per l'input file iOS
    if (fm === 'import') handleOpenFile();
    else if (fm === 'export') handleDownloadFile();
    else if (fm === 'gemini') handleCopyGeminiContext();
    else if (fm === 'bind') rebindFile();
    else if (fm === 'new') handleNewFile();
  });
  document.getElementById('hiddenFileInput').addEventListener('change', handleHiddenFileChange);
  document.getElementById('tabContainer').addEventListener('click', e => {
    const btn = e.target.closest('.tab-item');
    if (btn) handleTabSwitch(btn.dataset.tab);
  });
  const dateInput = document.getElementById('logDateInput');
  dateInput.addEventListener('change', handleLogDateChange);
  const stepDay = direction => {
    dateInput.max = todayStr();
    dateInput.value = _activeDate || dateInput.max;
    dateInput.stepUp(direction);
    handleLogDateChange();
  };
  document.getElementById('dayPrev').addEventListener('click', () => stepDay(-1));
  document.getElementById('dayNext').addEventListener('click', () => stepDay(1));
  document.getElementById('logInput').addEventListener('input', () => {
    rememberEdit(lastEditorText,true);
    captureCurrentDraftSync();
    schedulePreviewAndDraft();
  });
  // iOS può killare la PWA in background in qualsiasi momento: consolida
  // l'autosave e la bozza subito, prima di perdere il processo
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { autosaveCommit(); stashCurrentDraft(); }
    else handleAppResume();
  });
  window.addEventListener('pagehide', () => { autosaveCommit(); stashCurrentDraft(); });
  document.getElementById('btnDeleteDay').addEventListener('click', handleDeleteDay);
  // Arrow esplicite: passare handleQuickAdd diretto farebbe da MouseEvent un "bang" veritiero
  document.getElementById('btnQaAdd').addEventListener('click', () => handleQuickAdd(false));
  document.getElementById('btnQaAddBang').addEventListener('click', () => handleQuickAdd(true));
  document.getElementById('qaAbbr').addEventListener('input', e => {
    e.target.value = e.target.value.toUpperCase();
    byId('qaWeight').value = byId('qaReps').value = '';
    updateQaHint();
  });
  document.getElementById('qaWeight').addEventListener('keydown', e => { if (e.key === 'Enter') handleQuickAdd(false); });
  document.getElementById('qaReps').addEventListener('keydown', e => { if (e.key === 'Enter') handleQuickAdd(false); });

  document.getElementById('nameCard').addEventListener('click', handleNameCardClick);
  document.getElementById('nameCard').addEventListener('input', handleNameCardInput);
  document.getElementById('preview').addEventListener('click', e => {

    // Il conto set per set si apre a richiesta: è stato di sola vista, nessun dato da proteggere
    const conto = e.target.closest('[data-action="conto"]');
    if (conto) {
      State.contoAperto = State.contoAperto === conto.dataset.conto ? null : conto.dataset.conto;
      renderLogPreview();
      return;
    }
  });
  document.getElementById('nameCard').addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.id === 'ncInput') {
      e.preventDefault();
      handleNameCardClick({ target: e.target.closest('.name-card').querySelector('[data-action="nc-done"]') });
    }
  });
  document.getElementById('storicoContent').addEventListener('click', e => {
    const editBtn = e.target.closest('[data-action="edit"]');
    if (editBtn) { handleEditSession(editBtn.dataset.date); return; }
    const row = e.target.closest('.arc-row');
    if (row) {
      const d = row.dataset.date;
      if (_arcOpen.has(d)) _arcOpen.delete(d); else _arcOpen.add(d);
      renderStorico({ skipStats: true });
    }
  });
  document.getElementById('arcHead').addEventListener('click', e => {
    if (e.target.closest('[data-action="open-nomi"]')) toggleNomi(true);
  });
  document.getElementById('btnNomiBack').addEventListener('click', () => toggleNomi(false));
  document.getElementById('neglectedWrap').addEventListener('click', handleNeglectedClick);
  document.getElementById('storicoSearch').addEventListener('input', () => {
    clearTimeout(_searchTimer);
    _searchTimer = setTimeout(() => renderStorico({ skipStats: true }), 180);
  });
  document.getElementById('exSelect').addEventListener('change', () => renderTrend());
  document.getElementById('metricSeg').addEventListener('click', e => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    State.trendMetric = btn.dataset.metric;
    renderTrend({ chartOnly: true });
  });
  document.getElementById('muscleVolumeSection').addEventListener('change', e => {
    if (e.target.id === 'sfaRangeSel') renderSFA();
  });
  document.getElementById('glossarioContent').addEventListener('click', e => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    if (b.dataset.act === 'palette') {
      // Aprire/chiudere la tavolozza è puro stato UI: nessun dato da proteggere
      State.palette = State.palette === b.dataset.abbr ? null : b.dataset.abbr;
      renderGlossario();
      return;
    }
    if (datasetMutationBlocked()) return;
    if (b.dataset.act === 'cycle') handleMuscleCycle(b.dataset.abbr, b.dataset.m);
    else if (b.dataset.act === 'inv') {
      // la notazione cambia il significato delle righe già scritte: si rileggono (il testo resta com'è)
      setExOpt(b.dataset.abbr, 'inv', !isInv(b.dataset.abbr));
      reparseNotation([b.dataset.abbr]);
      persistExOptsDebounced();
      renderGlossario();
    }
    else if (b.dataset.act === 'tara') {
      setExOpt(b.dataset.abbr, 'tara', parseFloat(b.dataset.v));
      persistExOptsDebounced();
      renderGlossario();
    }
    else if (b.dataset.act === 'sugg') {
      const m = suggerisci(b.dataset.abbr);
      if (m) {
        State.muscleGroups[b.dataset.abbr] = { ...m };
        persistMuscleGroupsDebounced();
        renderGlossario();
      }
    }
  });
  document.getElementById('btnAddGlossary').addEventListener('click', handleAddGlossaryEntry);
  document.getElementById('glNewAbbr').addEventListener('input', e => { e.target.value = e.target.value.toUpperCase(); });
  const glEnter = e => { if (e.key === 'Enter') handleAddGlossaryEntry(); };
  document.getElementById('glNewAbbr').addEventListener('keydown', glEnter);
  document.getElementById('glNewName').addEventListener('keydown', glEnter);

  setupSwipeGesture();
  setupMineral();
  setupKeyboardHeal();
}

function normalizeStoredSession(session, exOpts = State.exOpts) {
  if (!session || !isRealISODate(session.date) || typeof session.raw !== 'string') {
    throw new Error('Sessione locale non valida');
  }
  const lines = parseAllLines(session.raw, exOpts);
  const legacy = Array.isArray(session.exercises) && session.exercises.length &&
    (lines.some(line => line.type === 'invalid') || !lines.some(line => line.type === 'exercise'));
  return { ...session, lines, exercises: legacy ? session.exercises : lines.filter(line => line.type === 'exercise'),
    bodyWeight: session.bodyWeight ?? lines.find(line => line.type === 'bw')?.weight ?? null };
}

function normalizeStoredSessions(value, exOpts = State.exOpts) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('Archivio sessioni non valido');
  const seen = new Set();
  return value.map(item => {
    const session = normalizeStoredSession(item, exOpts);
    if (seen.has(session.date)) throw new Error('Data locale duplicata: ' + session.date);
    seen.add(session.date);
    return session;
  }).sort((a, b) => b.date.localeCompare(a.date));
}

function normalizeStoredDrafts(value) {
  if (!value || typeof value !== 'object') return {};
  if (typeof value.date === 'string' && typeof value.raw === 'string') {
    return isRealISODate(value.date) && value.raw.trim() ? { [value.date]: value.raw } : {};
  }
  return Object.fromEntries(Object.entries(value).filter(([date, raw]) =>
    isRealISODate(date) && typeof raw === 'string' && raw.trim()));
}

function normalizeObject(value, label) {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(label + ' non valido');
  return value;
}

async function migrateLegacyStorage() {
  if (typeof localStorage === 'undefined') return;
  const candidates = [];
  const rawSessions = localStorage.getItem('workout_log_sessions');
  const rawGlossary = localStorage.getItem('workout_log_glossary');
  if (rawSessions != null) {
    try {
      const value = JSON.parse(rawSessions);
      if (!Array.isArray(value)) throw new Error('sessioni legacy non valide');
      candidates.push({ legacyKey: 'workout_log_sessions', key: CONFIG.SESSIONS, value });
    } catch (error) { console.warn('Migrazione sessioni legacy ignorata', error); }
  }
  if (rawGlossary != null) {
    try {
      const value = JSON.parse(rawGlossary);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('glossario legacy non valido');
      candidates.push({ legacyKey: 'workout_log_glossary', key: CONFIG.GLOSSARY, value });
    } catch (error) { console.warn('Migrazione glossario legacy ignorata', error); }
  }
  if (!candidates.length) return;

  const current = await DB.getMany(candidates.map(item => item.key));
  const writes = {};
  for (const item of candidates) {
    if (current[item.key] == null) writes[item.key] = item.value;
  }
  if (Object.keys(writes).length) await queueLocalWrite(() => DB.setMany(writes));
  // Si elimina la copia legacy solo dopo il completamento della transazione.
  candidates.forEach(item => localStorage.removeItem(item.legacyKey));
}

function initializeLogUIImmediately() {
  const dateInput = document.getElementById('logDateInput');
  const logInput = document.getElementById('logInput');
  const today = todayStr();
  dateInput.max = today;
  if (!isRealISODate(dateInput.value) || dateInput.value > today) dateInput.value = today;
  _activeDate = dateInput.value;

  const recovered = recoveryDrafts();
  State.pendingDrafts = { ...State.pendingDrafts, ...recovered };
  if (recovered[_activeDate] !== undefined) {
    const entry = getRecoveryJournal()[_activeDate];
    if (entry?.baseKnown) _inputBaseRawByDate.set(_activeDate, entry.baseRaw);
    logInput.value = recovered[_activeDate];
    _logInputDirty = true;
    _saveState = 'dirty';
  } else {
    _saveState = 'loading';
  }

  renderHero();
  renderHeroStats();
  renderLogPreview();
  renderNeglected();
  renderFileStatus();
}

function scheduleServiceWorkerRegistration() {
  if (!('serviceWorker' in navigator)) return;
  const register = () => navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch(error =>
    console.warn('Service worker non registrato', error));
  if ('requestIdleCallback' in window) requestIdleCallback(register, { timeout: 1500 });
  else setTimeout(register, 0);
}

function requestDurableStorage() {
  if (navigator.storage?.persist) {
    setTimeout(() => navigator.storage.persist().catch(() => {}), 0);
  }
}

function hydrateApp() {
  if (_hydrationState === 'ready') return Promise.resolve(true);
  if (_hydrationPromise) return _hydrationPromise;

  const revisionsAtStart = new Map(_inputRevisionByDate);
  const draftsAtStart = { ...State.pendingDrafts };
  _hydrationState = 'loading';

  const work = (async () => {
    await migrateLegacyStorage();
    // Una sola transazione di lettura: o arrivano tutte le chiavi, oppure non
    // si considera l'archivio vuoto e non si abilita alcun autosave distruttivo.
    const values = await DB.getMany([
      CONFIG.SESSIONS,
      CONFIG.GLOSSARY,
      CONFIG.MUSCLE_GROUPS,
      CONFIG.MUSCLE_GROUPS_V1,
      CONFIG.DRAFT,
      CONFIG.EX_OPTS,
    ]);
    const glossary = normalizeObject(values[CONFIG.GLOSSARY], 'Glossario');
    const exOpts = normalizeObject(values[CONFIG.EX_OPTS], 'Opzioni esercizi');
    const sessions = normalizeStoredSessions(values[CONFIG.SESSIONS], exOpts);
    // Migrazione gruppi v1 → v2: la stringa piatta ("petto") diventa mappa
    // ({petto:1}) solo se la v2 non esiste ancora. Una v2 vuota ({}) è uno
    // stato legittimo (es. dopo "Nuovo quaderno") e NON riapre la v1.
    let muscleGroupsRaw = values[CONFIG.MUSCLE_GROUPS];
    let migrateV1 = false;
    if (muscleGroupsRaw == null && values[CONFIG.MUSCLE_GROUPS_V1] != null) {
      muscleGroupsRaw = normalizeObject(values[CONFIG.MUSCLE_GROUPS_V1], 'Gruppi muscolari');
      migrateV1 = true;
    }
    const muscleGroups = normalizeMuscleGroups(normalizeObject(muscleGroupsRaw, 'Gruppi muscolari'));
    const storedDrafts = normalizeStoredDrafts(values[CONFIG.DRAFT]);

    const currentDate = _activeDate || todayStr();
    const currentRaw = document.getElementById('logInput').value;
    const preserveCurrentInput = _logInputDirty ||
      (_inputRevisionByDate.get(currentDate) || 0) !== (revisionsAtStart.get(currentDate) || 0);

    State.exOpts = { ...exOpts };
    replaceSessionsInMemory(sessions);
    _durableRawByDate.clear();
    sessions.forEach(session => _durableRawByDate.set(session.date, session.raw.trim()));
    _durableDraftRawByDate.clear();
    Object.entries(storedDrafts).forEach(([date, raw]) => _durableDraftRawByDate.set(date, raw));
    State.glossary = { ...glossary };
    State.muscleGroups = { ...muscleGroups };
    // Prima apertura con lo storico: notazione e tara rilevate una volta sola
    const rilevate = detectExOpts();
    if (migrateV1) {
      // La v1 resta al suo posto come rete di sicurezza; la v2 diventa la
      // verità da qui in poi. Errore non bloccante: si ritenterà al prossimo avvio.
      queueLocalWrite(() => DB.set(CONFIG.MUSCLE_GROUPS, { ...muscleGroups }))
        .catch(error => console.warn('Migrazione gruppi muscolari rimandata', error));
    }

    const sessionByDate = new Map(sessions.map(session => [session.date, session]));
    const liveDrafts = { ...draftsAtStart, ...State.pendingDrafts };
    const journal = getRecoveryJournal();
    if (preserveCurrentInput) liveDrafts[currentDate] = currentRaw;
    const dates = new Set([
      ...Object.keys(storedDrafts),
      ...Object.keys(liveDrafts),
      ...Object.keys(journal),
    ]);
    const pending = {};
    let reconciledAny = false;
    for (const date of dates) {
      const sessionRaw = sessionByDate.get(date)?.raw || '';
      const durableDraft = storedDrafts[date];
      const baseRaw = durableDraft !== undefined ? durableDraft : sessionRaw;
      const hasTransient = Object.hasOwn(liveDrafts, date) || journal[date] !== undefined;
      const candidateRaw = Object.hasOwn(liveDrafts, date) ? liveDrafts[date]
        : journal[date]?.raw;

      _inputBaseRawByDate.set(date, baseRaw);
      if (!hasTransient || !String(candidateRaw || '').trim()) {
        if (durableDraft !== undefined) pending[date] = durableDraft;
        continue;
      }

      const reconciled = mergeWithoutDataLoss(baseRaw, candidateRaw, journal[date]);
      const equalsDurableSession = durableDraft === undefined &&
        reconciled.raw.trim() === sessionRaw.trim();
      const equalsDurableDraft = durableDraft !== undefined &&
        reconciled.raw.trim() === durableDraft.trim();
      if (!equalsDurableSession && reconciled.raw.trim()) pending[date] = reconciled.raw;
      if (reconciled.merged) reconciledAny = true;

      if (equalsDurableSession || equalsDurableDraft) {
        if (journal[date]) clearRecoveryDraft(date, journal[date].raw);
      } else if (reconciled.raw !== durableDraft) {
        journalDraft(date, reconciled.raw);
      }
    }
    State.pendingDrafts = pending;
    _hydrationState = 'ready';
    const currentSession = getSessByDate().get(currentDate);
    const currentDraft = pending[currentDate];
    document.getElementById('logInput').value = currentDraft !== undefined
      ? currentDraft : (currentSession ? currentSession.raw : '');
    _inputBaseRawByDate.set(currentDate, _durableDraftRawByDate.has(currentDate)
      ? _durableDraftRawByDate.get(currentDate) : (currentSession?.raw || ''));
    _logInputDirty = currentDraft !== undefined;
    _saveState = State.pendingDrafts[currentDate] !== undefined || _logInputDirty ? 'dirty' : 'saved';

    renderHero();
    renderHeroStats();
    renderLogPreview();
    renderNeglected();
    renderFileStatus();
    if (State.currentTab === 'storico') { renderStorico(); if (_nomiOpen) renderGlossario(); }
    if (State.currentTab === 'trend') renderTrend();
    if (reconciledAny) showToast('Vecchio e nuovo testo conservati insieme');
    if (rilevate.length) {
      persistExOpts();
      showToast(rilevate.join(' · ') + ' · si cambia in Nomi', 8000);
    }

    const activeRaw = document.getElementById('logInput').value;
    if (activeRaw.trim()) {
      const parsed = parseAllLines(activeRaw);
      if (parsed.some(line => line.type === 'exercise' || line.type === 'bw')) {
        if (!(await autosaveCommit())) await stashCurrentDraft();
      } else await stashCurrentDraft();
    }
    return true;
  })().catch(error => {
    console.error('Caricamento archivio locale non riuscito', error);
    _hydrationState = 'error';
    _saveState = 'error';
    const date = _activeDate || document.getElementById('logDateInput')?.value;
    const raw = document.getElementById('logInput')?.value || '';
    const journaled = date ? journalDraft(date, raw) : false;
    renderFileStatus();
    const toast = document.getElementById('toast');
    if (toast) showToast(journaled
      ? '⚠ Archivio non disponibile — recupero attivo'
      : '⚠ Archivio e recupero non disponibili');
    return false;
  });

  _hydrationPromise = work.finally(() => {
    if (_hydrationState === 'error') _hydrationPromise = null;
  });
  return _hydrationPromise;
}

async function initApp() {
  // Nessun await prima dell'interfaccia: anche con IndexedDB bloccato la
  // schermata d'input e i listener esistono nel primo frame.
  renderTopbarMark();
  attachGlobalListeners();
  initializeLogUIImmediately();
  scheduleServiceWorkerRegistration();
  requestDurableStorage();
  // Cede davvero un frame al browser prima di parsing/migrazione legacy.
  // In pagina nascosta rAF è sospeso (PWA rilanciata in background): senza
  // fallback l'idratazione resterebbe appesa finché la pagina non è visibile.
  await new Promise(resolve => {
    let done = false;
    const finish = () => { if (!done) { done = true; setTimeout(resolve, 0); } };
    if ('requestAnimationFrame' in window) window.requestAnimationFrame(finish);
    setTimeout(finish, 250);
  });
  return hydrateApp();
}

// L'avvio e' demandato al piccolo loader in index.html: in questo modo WebKit
// puo' mostrare la shell prima di compilare ed eseguire questo file.
