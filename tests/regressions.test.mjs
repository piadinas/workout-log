import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const script = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
assert.ok(script, 'app.js should contain the application code');

function loadApp(overrides = {}) {
  const context = {
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    document: { addEventListener() {} },
    window: {},
    navigator: {},
    ...overrides,
  };
  vm.createContext(context);
  vm.runInContext(script, context, { filename: 'app.js' });
  return context;
}

const plain = value => JSON.parse(JSON.stringify(value));
const flushTasks = () => new Promise(resolve => setImmediate(resolve));

function memoryLocalStorage(initial = {}) {
  const values = new Map(Object.entries(initial).map(([key, value]) => [key, String(value)]));
  return {
    values,
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
}

function controlledTimers() {
  let nextId = 1;
  const tasks = new Map();
  return {
    tasks,
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      tasks.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) { tasks.delete(id); },
    async runNext() {
      const next = tasks.entries().next();
      assert.equal(next.done, false, 'expected a scheduled timer');
      const [id, task] = next.value;
      tasks.delete(id);
      return task.fn();
    },
  };
}

test('a workout line is atomic: malformed or zero-valued segments invalidate it', () => {
  const context = loadApp();
  const invalidLines = [
    'BP 3x10@60 + BAD',
    'BP BAD + 3x10@60',
    'BP 3x10@60 +',
    'BP 3x10@60 ++ 2x5@80',
    'BP 0x10@60',
    'BP 3x0@60',
    'BP 3x10@0',
    'BP 0',
    'BP 10@0',
  ];

  for (const line of invalidLines) {
    assert.equal(context.parseWorkoutLine(line), null, `${line} must not be partially accepted`);
    assert.deepEqual(
      plain(context.parseAllLines(line)),
      [{ type: 'invalid', text: line }],
      `${line} must remain visible as an invalid line`,
    );
  }

  const valid = plain(context.parseWorkoutLine('BP 3x10@60 + 2x5@80'));
  assert.deepEqual(valid.segments, [
    { count: 3, reps: 10, weight: 60, warm: false, bang: null },
    { count: 2, reps: 5, weight: 80, warm: false, bang: null },
  ]);
  assert.deepEqual(
    plain(context.parseWorkoutLine('PU 3x10')).segments,
    [{ count: 3, reps: 10, weight: null, warm: false, bang: null }],
    'an omitted weight still represents a valid bodyweight exercise',
  );
});

test('import rejects duplicate dates before either workout block can overwrite the other', () => {
  const context = loadApp();
  const duplicateDateFile = [
    '# 2026-07-10',
    'BP 3x10@60',
    '// prima parte',
    '',
    '# 2026-07-10',
    'SQ 5x5@100',
    '// seconda parte',
    '',
  ].join('\n');

  assert.throws(
    () => context.txtToSessions(duplicateDateFile),
    /Data duplicata: 2026-07-10/,
    'ambiguous files must fail explicitly instead of silently selecting one workout',
  );
});

function trendFixture() {
  const elements = new Map();
  const makeElement = () => ({
    value: '',
    dataset: {},
    style: {},
    innerHTML: '',
    textContent: '',
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {},
    querySelectorAll() { return []; },
  });
  for (const id of ['exSelect', 'metricSeg', 'trendEmpty', 'chartWrap', 'trendBig', 'statsGrid', 'stagnationBanner']) {
    elements.set(id, makeElement());
  }
  elements.get('exSelect').value = 'BP';
  elements.get('metricSeg').querySelectorAll = () => [makeElement(), makeElement(), makeElement()];
  const document = {
    addEventListener() {},
    getElementById(id) {
      assert.ok(elements.has(id), `unexpected trend element requested: ${id}`);
      return elements.get(id);
    },
  };
  return { document, elements };
}

test('trend metrics aggregate repeated occurrences of the same exercise in one session', () => {
  const fixture = trendFixture();
  const context = loadApp({ document: fixture.document });
  vm.runInContext(`
    State.sessions = [
      {
        date: '2026-07-10', bodyWeight: null,
        exercises: [parseWorkoutLine('BP 3x10@60'), parseWorkoutLine('BP 2x5@80')]
      },
      {
        date: '2026-07-01', bodyWeight: null,
        exercises: [parseWorkoutLine('BP 1x5@50')]
      }
    ];
    renderSVGChart = (_container, pts) => { globalThis.__capturedTrendPoints = pts; };
  `, context);

  const expected = {
    peak: [50, 80],
    volume: [250, 2600],
    e1rm: [58, 93],
  };
  for (const [metric, values] of Object.entries(expected)) {
    vm.runInContext(`State.trendMetric = ${JSON.stringify(metric)}; renderTrend({ chartOnly: true });`, context);
    const points = plain(vm.runInContext('__capturedTrendPoints', context));
    assert.deepEqual(points.map(point => point.value), values, `${metric} must include every BP row on 2026-07-10`);
  }
});

function readableIndexedDB() {
  let openCount = 0;
  const db = {
    transaction() {
      const transaction = {
        objectStore() {
          return {
            getAll() { return this.get(); },
            get() {
              const request = {};
              queueMicrotask(() => {
                request.result = undefined;
                request.onsuccess?.();
                queueMicrotask(() => transaction.oncomplete?.());
              });
              return request;
            },
          };
        },
      };
      return transaction;
    },
  };
  return {
    get openCount() { return openCount; },
    open() {
      openCount += 1;
      const request = {};
      queueMicrotask(() => request.onsuccess?.({ target: { result: db } }));
      return request;
    },
  };
}

test('parallel reads share one in-flight IndexedDB open', async () => {
  const indexedDB = readableIndexedDB();
  const context = loadApp({ indexedDB });
  await vm.runInContext(`Promise.all([
    DB.get('sessions_v1'),
    DB.get('glossary_v1'),
    DB.get('musclegroups_v2'),
    DB.get('draft_v1')
  ])`, context);
  assert.equal(indexedDB.openCount, 1, 'startup must not open the same database four times');
});

function controlledWritableIndexedDB() {
  let transaction;
  let putRequest;
  const db = {
    transaction() {
      transaction = {
        error: null,
        objectStore() {
          return {
            put() {
              putRequest = {};
              return putRequest;
            },
          };
        },
      };
      return transaction;
    },
  };
  const indexedDB = {
    open() {
      const request = {};
      queueMicrotask(() => request.onsuccess?.({ target: { result: db } }));
      return request;
    },
  };
  return {
    indexedDB,
    get transaction() { return transaction; },
    get putRequest() { return putRequest; },
  };
}

function transactionalIndexedDB(initialValues) {
  const { sessions_v1 = [], ...metadata } = initialValues;
  const stores = {
    kv: new Map(Object.entries(metadata)),
    sessions_by_date: new Map(sessions_v1.map(item => [item.date, structuredClone(item)])),
  };
  const writes = [];
  let queue = Promise.resolve();
  const db = {
    transaction() {
      const tasks = [];
      const tx = {
        abort() { tx.error = new Error('transaction aborted'); },
        objectStore(name) {
          const request = action => {
            const req = {};
            tasks.push(() => { req.result = action(); req.onsuccess?.(); });
            return req;
          };
          return {
            get: key => request(() => structuredClone(stores[name].get(key))),
            getAll: () => request(() => structuredClone([...stores[name].values()])),
            put: (value, key) => request(() => {
              writes.push([name, key]);
              stores[name].set(key, structuredClone(value));
            }),
            delete: key => request(() => { writes.push([name, key]); stores[name].delete(key); }),
          };
        },
      };
      queue = queue.then(() => {
        while (tasks.length && !tx.error) tasks.shift()();
        if (tx.error) tx.onabort?.();
        else tx.oncomplete?.();
      });
      return tx;
    },
  };
  return {
    indexedDB: {
      open() {
        const request = {};
        queueMicrotask(() => request.onsuccess?.({ target: { result: db } }));
        return request;
      },
    },
    writes,
    get(key) {
      return structuredClone(key === 'sessions_v1' ? [...stores.sessions_by_date.values()] : stores.kv.get(key));
    },
  };
}

async function protectedConcurrentMutation({ baseRaw, currentRaw, candidateRaw }) {
  const date = '2026-07-10';
  const storage = transactionalIndexedDB({
    sessions_v1: [{ date, raw: currentRaw, exercises: [], bodyWeight: null }],
    draft_v1: {},
  });
  const context = loadApp({ indexedDB: storage.indexedDB });
  const result = await vm.runInContext(`
    (() => {
      const raw = ${JSON.stringify(candidateRaw)};
      const lines = parseAllLines(raw);
      const bodyWeight = lines.find(line => line.type === 'bw')?.weight ?? null;
      return DB.mutateWorkout(
        ${JSON.stringify(date)},
        {
          date: ${JSON.stringify(date)},
          raw,
          exercises: lines.filter(line => line.type === 'exercise'),
          bodyWeight,
        },
        null,
        {
          protectConcurrent: true,
          recoveryEntry: { baseKnown: true, baseRaw: ${JSON.stringify(baseRaw)} },
        },
      );
    })()
  `, context);
  return {
    date,
    result: plain(result),
    storedSessions: storage.get('sessions_v1'),
    storedDrafts: storage.get('draft_v1'),
  };
}

test('protected workout mutation preserves a same-date session changed by another tab', async () => {
  const combinable = await protectedConcurrentMutation({
    baseRaw: 'BP 3x10@60',
    currentRaw: 'BP 3x10@60\nSQ 5x5@100',
    candidateRaw: 'BP 3x10@60\nDL 3x5@120',
  });
  const mergedSession = combinable.result.session;
  assert.equal(combinable.result.merged, true);
  assert.equal(combinable.result.conflicted, false);
  assert.match(mergedSession.raw, /SQ 5x5@100/, 'the concurrent version must not be overwritten');
  assert.match(mergedSession.raw, /DL 3x5@120/, 'the new proposal must also be retained');
  assert.equal(
    mergedSession.raw.split('\n').filter(line => line.trim() === 'BP 3x10@60').length,
    1,
    'the common base must appear only once after a three-way append merge',
  );
  assert.equal(
    mergedSession.exercises.filter(exercise => exercise.abbr === 'BP').length,
    1,
    'the common base must contribute to metrics only once',
  );
  assert.equal(combinable.result.drafts[combinable.date], undefined);
  assert.equal(combinable.storedSessions[0].raw, mergedSession.raw, 'the merged result must reach durable storage');

  const sharedSuffix = await protectedConcurrentMutation({
    baseRaw: 'BP 3x10@60',
    currentRaw: 'BP 3x10@60\nSQ 5x5@100\nDL 3x5@120',
    candidateRaw: 'BP 3x10@60\nSQ 5x5@100\nOHP 3x8@40',
  });
  const sharedSuffixSession = sharedSuffix.result.session;
  assert.equal(sharedSuffix.result.conflicted, false);
  assert.equal(
    sharedSuffixSession.raw.split('\n').filter(line => line.trim() === 'SQ 5x5@100').length,
    1,
    'the longest common prefix inside concurrent suffixes must appear only once',
  );
  assert.equal(
    sharedSuffixSession.exercises.filter(exercise => exercise.abbr === 'SQ').length,
    1,
    'the shared suffix prefix must contribute to metrics only once',
  );
  assert.match(sharedSuffixSession.raw, /DL 3x5@120/, 'the current suffix branch must survive');
  assert.match(sharedSuffixSession.raw, /OHP 3x8@40/, 'the candidate suffix branch must survive');
  assert.equal(sharedSuffix.result.drafts[sharedSuffix.date], undefined);

  const divergent = await protectedConcurrentMutation({
    baseRaw: 'BP 3x10@60',
    currentRaw: 'BP 3x10@65',
    candidateRaw: 'BP 5x5@70',
  });
  const divergentSession = divergent.result.session;
  const divergentDraft = divergent.result.drafts[divergent.date];
  assert.equal(divergent.result.merged, true);
  assert.equal(divergent.result.conflicted, true);
  assert.equal(divergentSession.raw, 'BP 3x10@65', 'a divergent valid proposal must not replace the concurrent session');
  assert.match(divergentDraft, /BP 3x10@65/, 'the concurrent valid version must remain in the conflict draft');
  assert.match(divergentDraft, /BP 5x5@70/, 'the proposed valid version must remain in the conflict draft');
  assert.equal(divergent.storedSessions[0].raw, 'BP 3x10@65');
  assert.equal(divergent.storedDrafts[divergent.date], divergentDraft);

  const conflicting = await protectedConcurrentMutation({
    baseRaw: 'BW 80',
    currentRaw: 'BW 79',
    candidateRaw: 'BW 81',
  });
  const preservedSession = conflicting.result.session;
  const conflictDraft = conflicting.result.drafts[conflicting.date];
  assert.equal(conflicting.result.merged, true);
  assert.equal(conflicting.result.conflicted, true);
  assert.equal(preservedSession.raw, 'BW 79', 'an unmergeable proposal must not replace the concurrent session');
  assert.match(conflictDraft, /BW 79/, 'the concurrent value must be retained in the conflict draft');
  assert.match(conflictDraft, /BW 81/, 'the proposed value must be retained in the conflict draft');
  assert.equal(conflicting.storedSessions[0].raw, 'BW 79');
  assert.equal(conflicting.storedDrafts[conflicting.date], conflictDraft);
});

test('stale draft cleanup preserves a newer same-date draft', async () => {
  const date = '2026-07-10';
  const staleDraft = 'BP 3x10@60';
  const newerDraft = 'SQ 5x5@100';
  const storage = transactionalIndexedDB({
    sessions_v1: [],
    draft_v1: { [date]: newerDraft },
  });
  const context = loadApp({ indexedDB: storage.indexedDB });
  const result = plain(await vm.runInContext(`DB.mutateWorkout(
    ${JSON.stringify(date)},
    undefined,
    null,
    { expectedDraftRaw: ${JSON.stringify(staleDraft)} }
  )`, context));

  assert.equal(result.draftPreserved, true);
  assert.equal(result.drafts[date], newerDraft);
  assert.equal(storage.get('draft_v1')[date], newerDraft, 'stale cleanup must not delete a newer draft');
  assert.deepEqual(storage.get('sessions_v1'), []);
});

test('concurrent protected draft writes merge instead of overwriting one another', async () => {
  const date = '2026-07-10';
  const baseRaw = 'BP 3x10@60';
  const firstRaw = baseRaw + '\nSQ 5x5@100';
  const secondRaw = baseRaw + '\nDL 3x5@120';
  const storage = transactionalIndexedDB({
    sessions_v1: [],
    draft_v1: { [date]: baseRaw },
  });
  const context = loadApp({ indexedDB: storage.indexedDB });
  const results = plain(await vm.runInContext(`Promise.all([
    DB.mutateWorkout(
      ${JSON.stringify(date)}, undefined, ${JSON.stringify(firstRaw)},
      { protectDraft: true, recoveryEntry: { baseKnown: true, baseRaw: ${JSON.stringify(baseRaw)} } }
    ),
    DB.mutateWorkout(
      ${JSON.stringify(date)}, undefined, ${JSON.stringify(secondRaw)},
      { protectDraft: true, recoveryEntry: { baseKnown: true, baseRaw: ${JSON.stringify(baseRaw)} } }
    )
  ])`, context));

  const durableDraft = storage.get('draft_v1')[date];
  assert.match(durableDraft, /SQ 5x5@100/, 'the first concurrent draft must survive');
  assert.match(durableDraft, /DL 3x5@120/, 'the second concurrent draft must survive');
  assert.ok(results.some(result => result.draftMerged), 'one serialized transaction should detect and merge the concurrent draft');
  assert.deepEqual(storage.get('sessions_v1'), []);
});

test('a known BW conflict draft can be resolved into the chosen session', async () => {
  const date = '2026-07-10';
  const storage = transactionalIndexedDB({
    sessions_v1: [{ date, raw: 'BW 79', exercises: [], bodyWeight: 79 }],
    draft_v1: {},
  });
  const context = loadApp({ indexedDB: storage.indexedDB });
  vm.runInContext(`
    globalThis.__saveProtectedBW = (raw, baseRaw) => {
      const lines = parseAllLines(raw);
      return DB.mutateWorkout(
        ${JSON.stringify(date)},
        {
          date: ${JSON.stringify(date)},
          raw,
          exercises: lines.filter(line => line.type === 'exercise'),
          bodyWeight: lines.find(line => line.type === 'bw')?.weight ?? null,
        },
        null,
        { protectConcurrent: true, recoveryEntry: { baseKnown: true, baseRaw } },
      );
    };
  `, context);

  const conflict = plain(await vm.runInContext(`__saveProtectedBW('BW 81', 'BW 80')`, context));
  const conflictDraft = conflict.drafts[date];
  assert.equal(conflict.conflicted, true);
  assert.match(conflictDraft, /BW 79/);
  assert.match(conflictDraft, /BW 81/);

  context.__knownConflictDraft = conflictDraft;
  const resolved = plain(await vm.runInContext(`__saveProtectedBW('BW 81', __knownConflictDraft)`, context));
  const resolvedSession = resolved.session;
  assert.equal(resolved.conflicted, false);
  assert.equal(resolvedSession.raw, 'BW 81');
  assert.equal(resolvedSession.bodyWeight, 81);
  assert.equal(resolved.drafts[date], undefined, 'choosing a value from the known conflict must remove its draft');
  assert.equal(storage.get('sessions_v1')[0].raw, 'BW 81');
  assert.equal(storage.get('draft_v1')[date], undefined);
});

test('sessionBaseRaw allows resolving a replacement draft that does not contain its session', async () => {
  const date = '2026-07-10';
  const sessionRaw = 'BP 3x10@60';
  const draftRaw = 'SQ 5x';
  const candidateRaw = 'SQ 5x5@100';
  const storage = transactionalIndexedDB({
    sessions_v1: [{
      date,
      raw: sessionRaw,
      exercises: [],
      bodyWeight: null,
    }],
    draft_v1: { [date]: draftRaw },
  });
  const context = loadApp({ indexedDB: storage.indexedDB });
  const result = plain(await vm.runInContext(`
    (() => {
      const raw = ${JSON.stringify(candidateRaw)};
      const lines = parseAllLines(raw);
      return DB.mutateWorkout(
        ${JSON.stringify(date)},
        {
          date: ${JSON.stringify(date)},
          raw,
          exercises: lines.filter(line => line.type === 'exercise'),
          bodyWeight: lines.find(line => line.type === 'bw')?.weight ?? null,
        },
        null,
        {
          protectConcurrent: true,
          recoveryEntry: {
            baseKnown: true,
            baseRaw: ${JSON.stringify(draftRaw)},
            sessionBaseKnown: true,
            sessionBaseRaw: ${JSON.stringify(sessionRaw)},
          },
        },
      );
    })()
  `, context));

  const resolvedSession = result.session;
  assert.equal(result.merged, false);
  assert.equal(result.conflicted, false);
  assert.equal(resolvedSession.raw, candidateRaw);
  assert.equal(resolvedSession.exercises[0].abbr, 'SQ');
  assert.equal(result.drafts[date], undefined, 'the resolved replacement draft must be removed');
  assert.equal(storage.get('sessions_v1')[0].raw, candidateRaw);
  assert.equal(storage.get('draft_v1')[date], undefined);
});

test('IndexedDB writes resolve only when their transaction commits', async () => {
  const controlled = controlledWritableIndexedDB();
  const context = loadApp({ indexedDB: controlled.indexedDB });
  let outcome = 'pending';
  const write = vm.runInContext(`DB.set('draft_v1', { '2026-07-10': 'BP 3x8@60' })`, context);
  write.then(() => { outcome = 'resolved'; }, () => { outcome = 'rejected'; });

  await flushTasks();
  assert.ok(controlled.putRequest, 'the write request should have started');
  controlled.putRequest.onsuccess?.();
  await flushTasks();
  assert.equal(outcome, 'pending', 'request success is not durable transaction success');

  controlled.transaction.oncomplete?.();
  await write;
  assert.equal(outcome, 'resolved');
});

test('IndexedDB writes reject if the transaction aborts after put succeeds', async () => {
  const controlled = controlledWritableIndexedDB();
  const context = loadApp({ indexedDB: controlled.indexedDB });
  const write = vm.runInContext(`DB.set('draft_v1', { '2026-07-10': 'BP 3x8@60' })`, context);

  await flushTasks();
  controlled.putRequest.onsuccess?.();
  controlled.transaction.error = new Error('transaction aborted');
  controlled.transaction.onabort?.();

  await assert.rejects(write, /aborted/i);
});

test('startup exposes the input before storage hydration and preserves text typed meanwhile', async () => {
  const elements = {
    logDateInput: { value: '', max: '' },
    logInput: { value: '' },
  };
  const localStorage = {
    values: new Map(),
    getItem(key) { return this.values.get(key) ?? null; },
    setItem(key, value) { this.values.set(key, String(value)); },
    removeItem(key) { this.values.delete(key); },
  };
  const document = {
    addEventListener() {},
    getElementById(id) {
      assert.ok(id in elements, `unexpected startup element requested: ${id}`);
      return elements[id];
    },
  };
  const context = loadApp({ document, localStorage });
  vm.runInContext(`
    renderTopbarMark = () => {};
    attachGlobalListeners = () => {};
    renderHero = () => {};
    renderHeroStats = () => {};
    renderLogPreview = () => {};
    renderNeglected = () => {};
    renderFileStatus = () => {};

    globalThis.__storageWrites = [];
    globalThis.__hydrationGate = new Promise(resolve => { globalThis.__resolveHydration = resolve; });
    DB.get = key => __hydrationGate.then(values => values[key] ?? null);
    DB.getMany = keys => __hydrationGate.then(values =>
      Object.fromEntries(keys.map(key => [key, values[key] ?? null])));
    DB.set = (key, value) => { __storageWrites.push({ [key]: value }); return Promise.resolve(); };
    DB.setMany = values => {
      __storageWrites.push(Array.isArray(values) ? Object.fromEntries(values) : values);
      return Promise.resolve();
    };
    DB.mutateWorkout = (date, session, draftRaw) => {
      __storageWrites.push({ [CONFIG.SESSIONS]: session, [CONFIG.DRAFT]: draftRaw });
      const sessions = State.sessions.filter(item => item.date !== date);
      if (session) sessions.push(session);
      sessions.sort((a, b) => b.date.localeCompare(a.date));
      return Promise.resolve({ sessions, drafts: { ...State.pendingDrafts } });
    };
  `, context);

  const init = vm.runInContext('initApp()', context);

  assert.match(elements.logDateInput.value, /^\d{4}-\d{2}-\d{2}$/, 'date input should be ready synchronously');
  assert.equal(vm.runInContext('_activeDate', context), elements.logDateInput.value);

  elements.logInput.value = 'BP 3x10@60';
  vm.runInContext(`
    _logInputDirty = true;
    if (typeof _inputRevision !== 'undefined') _inputRevision += 1;
    autosaveCommit();
  `, context);
  assert.equal(
    vm.runInContext(`__storageWrites.some(values => Object.hasOwn(values, CONFIG.SESSIONS))`, context),
    false,
    'pre-hydration autosave must not overwrite stored sessions',
  );

  vm.runInContext(`__resolveHydration({
    [CONFIG.SESSIONS]: [{
      date: '2026-07-01', raw: 'SQ 5x5@100', bodyWeight: null,
      exercises: [parseWorkoutLine('SQ 5x5@100')]
    }],
    [CONFIG.GLOSSARY]: {},
    [CONFIG.MUSCLE_GROUPS]: {},
    [CONFIG.DRAFT]: null
  })`, context);
  await init;
  await flushTasks();

  assert.equal(elements.logInput.value, 'BP 3x10@60', 'late hydration must not replace text already typed by the user');
  const history = plain(vm.runInContext('State.sessions', context));
  const historicSession = history.find(session => session.date === '2026-07-01');
  assert.ok(historicSession, 'the existing history must survive hydration');
  assert.equal(historicSession.raw, 'SQ 5x5@100');
});

async function runSameDateHydrationConflict({ storedSession = null, storedDraft = null }) {
  const date = '2026-07-10';
  const oldRaw = 'SQ 5x5@100';
  const newRaw = 'BP 3x10@60';
  const elements = {
    logDateInput: { value: date, max: '' },
    logInput: { value: '' },
  };
  const localStorage = {
    values: new Map(),
    getItem(key) { return this.values.get(key) ?? null; },
    setItem(key, value) { this.values.set(key, String(value)); },
    removeItem(key) { this.values.delete(key); },
  };
  const document = {
    addEventListener() {},
    getElementById(id) {
      assert.ok(id in elements, `unexpected hydration-conflict element requested: ${id}`);
      return elements[id];
    },
  };
  const context = loadApp({ document, localStorage });
  vm.runInContext(`
    renderTopbarMark = () => {};
    attachGlobalListeners = () => {};
    renderHero = () => {};
    renderHeroStats = () => {};
    renderLogPreview = () => {};
    renderNeglected = () => {};
    renderFileStatus = () => {};
    showToast = () => {};

    globalThis.__mutations = [];
    globalThis.__hydrationGate = new Promise(resolve => { globalThis.__resolveHydration = resolve; });
    DB.getMany = () => __hydrationGate;
    DB.set = () => Promise.resolve();
    DB.setMany = () => Promise.resolve();
    DB.mutateWorkout = (date, session, draftRaw) => {
      __mutations.push({ date, session, draftRaw });
      const sessions = State.sessions.filter(item => item.date !== date);
      if (session !== undefined && session !== null) sessions.push(session);
      sessions.sort((a, b) => b.date.localeCompare(a.date));
      const drafts = { ...State.pendingDrafts };
      if (draftRaw !== undefined) {
        if (typeof draftRaw === 'string' && draftRaw.trim()) drafts[date] = draftRaw;
        else delete drafts[date];
      }
      return Promise.resolve({ sessions, drafts });
    };
  `, context);

  const init = vm.runInContext('initApp()', context);
  assert.equal(elements.logInput.value, '', 'the input must start empty for this race');
  await flushTasks();

  elements.logInput.value = newRaw;
  vm.runInContext('captureCurrentDraftSync()', context);

  const sessions = storedSession ? [{
    date,
    raw: oldRaw,
    bodyWeight: null,
    exercises: [{
      abbr: 'SQ',
      segments: [{ count: 5, reps: 5, weight: 100 }],
      peakWeight: 100,
      volume: 2500,
      estimated1RM: 117,
      isMultiWeight: false,
      pattern: null,
    }],
  }] : [];
  const drafts = storedDraft ? { [date]: oldRaw } : null;
  context.__resolveHydration({
    sessions_v1: sessions,
    glossary_v1: {},
    musclegroups_v2: {},
    draft_v1: drafts,
  });
  await init;
  await flushTasks();

  return {
    date,
    oldRaw,
    newRaw,
    inputRaw: elements.logInput.value,
    stateSessions: plain(vm.runInContext('State.sessions', context)),
    mutations: plain(vm.runInContext('__mutations', context)),
  };
}

function assertSameDateConflictPreserved(result, sourceLabel) {
  assert.match(result.inputRaw, /SQ 5x5@100/, `${sourceLabel} text must remain in the active input`);
  assert.match(result.inputRaw, /BP 3x10@60/, 'text typed during hydration must remain in the active input');

  const saved = result.stateSessions.find(session => session.date === result.date);
  assert.ok(saved, 'the reconciled day must remain present as a session');
  assert.match(saved.raw, /SQ 5x5@100/, `${sourceLabel} text must remain in the reconciled session`);
  assert.match(saved.raw, /BP 3x10@60/, 'new text must remain in the reconciled session');

  const sessionMutations = result.mutations.filter(mutation => mutation.session?.raw);
  assert.ok(sessionMutations.length > 0, 'the reconciled workout should be durably committed');
  for (const mutation of sessionMutations) {
    assert.match(mutation.session.raw, /SQ 5x5@100/, 'no mutation may replace the old workout with only the new input');
    assert.match(mutation.session.raw, /BP 3x10@60/, 'the committed mutation must include the new input too');
  }
}

test('hydration merges same-date stored session with text typed into the initially empty input', async () => {
  const result = await runSameDateHydrationConflict({ storedSession: true });
  assertSameDateConflictPreserved(result, 'stored session');
});

test('hydration merges same-date stored draft with text typed into the initially empty input', async () => {
  const result = await runSameDateHydrationConflict({ storedDraft: true });
  assertSameDateConflictPreserved(result, 'stored draft');
});

test('per-date recovery journals from separate tabs do not overwrite one another', () => {
  const localStorage = memoryLocalStorage();
  const firstTab = loadApp({ localStorage });
  const secondTab = loadApp({ localStorage });

  assert.equal(firstTab.journalDraft('2026-07-10', 'BP 3x10@60'), true);
  assert.equal(secondTab.journalDraft('2026-07-11', 'SQ 5x5@100'), true);

  assert.ok(localStorage.getItem('workout_log_recovery_v1:2026-07-10'));
  assert.ok(localStorage.getItem('workout_log_recovery_v1:2026-07-11'));
  const combined = plain(loadApp({ localStorage }).recoveryDrafts());
  assert.deepEqual(combined, {
    '2026-07-10': 'BP 3x10@60',
    '2026-07-11': 'SQ 5x5@100',
  });

  firstTab.clearRecoveryDraft('2026-07-10', 'BP 3x10@60');
  assert.equal(localStorage.getItem('workout_log_recovery_v1:2026-07-10'), null);
  assert.ok(localStorage.getItem('workout_log_recovery_v1:2026-07-11'), 'clearing one day must not clear another tab\'s day');
  assert.deepEqual(plain(loadApp({ localStorage }).recoveryDrafts()), {
    '2026-07-11': 'SQ 5x5@100',
  });
});

test('autosave retry keeps using its original date after the user opens another day', async () => {
  const dateToRetry = '2026-07-10';
  const activeDate = '2026-07-11';
  const retryRaw = 'BP 3x10@60';
  const activeRaw = 'SQ 5x5@100';
  const timers = controlledTimers();
  const localStorage = memoryLocalStorage();
  const elements = {
    logDateInput: { value: activeDate },
    logInput: { value: activeRaw },
  };
  const document = {
    addEventListener() {},
    getElementById(id) {
      assert.ok(id in elements, `unexpected inactive-retry element requested: ${id}`);
      return elements[id];
    },
  };
  const context = loadApp({
    document,
    localStorage,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  vm.runInContext(`
    renderFileStatus = () => {};
    globalThis.__retryMutations = [];
    DB.mutateWorkout = (date, session, draftRaw) => {
      __retryMutations.push({ date, session, draftRaw });
      const sessions = State.sessions.filter(item => item.date !== date);
      if (session !== undefined && session !== null) sessions.push(session);
      return Promise.resolve({ sessions, drafts: {} });
    };
    _hydrationState = 'ready';
    _activeDate = ${JSON.stringify(activeDate)};
    State.pendingDrafts[${JSON.stringify(dateToRetry)}] = ${JSON.stringify(retryRaw)};
    journalDraft(${JSON.stringify(dateToRetry)}, ${JSON.stringify(retryRaw)});
    scheduleAutosaveRetry(${JSON.stringify(dateToRetry)});
  `, context);

  assert.equal(timers.tasks.size, 1);
  await timers.runNext();
  await flushTasks();

  const mutations = plain(vm.runInContext('__retryMutations', context));
  assert.equal(mutations.length, 1);
  assert.equal(mutations[0].date, dateToRetry);
  assert.equal(mutations[0].session.raw, retryRaw);
  assert.equal(mutations[0].draftRaw, null);
  assert.equal(elements.logInput.value, activeRaw, 'retrying an old date must not read or replace the active input');
  assert.equal(vm.runInContext('_activeDate', context), activeDate);
  assert.equal(vm.runInContext(`State.pendingDrafts[${JSON.stringify(dateToRetry)}]`, context), undefined);
  assert.equal(localStorage.getItem(`workout_log_recovery_v1:${dateToRetry}`), null);
  assert.equal(timers.tasks.size, 0, 'a successful inactive-date retry must not reschedule itself');
});

test('an import preserves input typed during its commit and blocks a concurrent reset', async () => {
  const activeDate = '2026-07-10';
  const concurrentRaw = 'BP 3x10@60';
  const importedDate = '2026-07-01';
  const timers = controlledTimers();
  const elements = {
    logDateInput: { value: activeDate },
    logInput: { value: '' },
    'tab-log': { setAttribute() {} },
  };
  const localStorage = memoryLocalStorage();
  const document = {
    addEventListener() {},
    querySelectorAll() { return []; },
    getElementById(id) {
      assert.ok(id in elements, `unexpected dataset-mutation element requested: ${id}`);
      return elements[id];
    },
  };
  const context = loadApp({
    document,
    localStorage,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  vm.runInContext(`
    hydrateApp = () => Promise.resolve(true);
    renderFileStatus = () => {};
    renderLogPreview = () => {};
    renderHeroStats = () => {};
    renderNeglected = () => {};
    renderAfterDatasetMutation = () => {};
    stopRestTimer = () => {};
    showToast = message => { globalThis.__datasetToasts.push(message); };
    globalThis.__datasetToasts = [];
    globalThis.__setManyCalls = [];
    globalThis.__mutationsDuringImport = [];
    globalThis.__importCommitGate = new Promise(resolve => { globalThis.__resolveImportCommit = resolve; });
    DB.setMany = values => {
      __setManyCalls.push(values);
      return __importCommitGate;
    };
    DB.mutateWorkout = (date, session, draftRaw) => {
      __mutationsDuringImport.push({ date, session, draftRaw });
      let sessions = [...State.sessions];
      if (session !== undefined) {
        sessions = sessions.filter(item => item.date !== date);
        if (session !== null) sessions.push(session);
      }
      sessions.sort((a, b) => b.date.localeCompare(a.date));
      const drafts = { ...State.pendingDrafts };
      if (draftRaw !== undefined) {
        if (typeof draftRaw === 'string' && draftRaw.trim()) drafts[date] = draftRaw;
        else delete drafts[date];
      }
      return Promise.resolve({ sessions, drafts });
    };
    _hydrationState = 'ready';
    _activeDate = ${JSON.stringify(activeDate)};
    globalThis.__importResult = importFromText(
      '# ${importedDate}\\nSQ 5x5@100\\n',
      'replacement.txt'
    );
  `, context);
  await flushTasks();

  assert.equal(vm.runInContext('_datasetBusy', context), true);
  assert.equal(vm.runInContext('__setManyCalls.length', context), 1);
  elements.logInput.value = concurrentRaw;
  vm.runInContext('captureCurrentDraftSync()', context);

  await vm.runInContext('handleNewFile()', context);
  assert.equal(vm.runInContext('__setManyCalls.length', context), 1, 'a reset must be blocked while import is committing');

  vm.runInContext('__resolveImportCommit()', context);
  assert.equal(await vm.runInContext('__importResult', context), true);
  await flushTasks();

  const sessions = plain(vm.runInContext('State.sessions', context));
  assert.match(sessions.find(session => session.date === importedDate)?.raw || '', /SQ 5x5@100/);
  assert.match(sessions.find(session => session.date === activeDate)?.raw || '', /BP 3x10@60/);
  assert.equal(elements.logInput.value, concurrentRaw);
  const concurrentMutations = plain(vm.runInContext('__mutationsDuringImport', context))
    .filter(mutation => mutation.date === activeDate && mutation.session);
  assert.ok(concurrentMutations.length > 0, 'input typed during import must be committed after reconciliation');
  assert.ok(concurrentMutations.every(mutation => mutation.session.raw === concurrentRaw));
  assert.equal(vm.runInContext('_datasetBusy', context), false);
  assert.equal(timers.tasks.size, 0, 'a successful reconciliation must not leave an autosave retry pending');
  assert.ok(
    plain(vm.runInContext('__datasetToasts', context)).includes('Operazione già in corso'),
    'the blocked reset should be visible to the user',
  );
});

test('a failed import leaves concurrent input in the per-date recovery journal', async () => {
  const activeDate = '2026-07-10';
  const existingRaw = 'DL 3x5@120';
  const concurrentRaw = 'BP 3x10@60';
  const timers = controlledTimers();
  const localStorage = memoryLocalStorage();
  const elements = {
    logDateInput: { value: activeDate },
    logInput: { value: existingRaw },
    'tab-log': { setAttribute() {} },
  };
  const document = {
    addEventListener() {},
    querySelectorAll() { return []; },
    getElementById(id) {
      assert.ok(id in elements, `unexpected failed-import element requested: ${id}`);
      return elements[id];
    },
  };
  const context = loadApp({
    document,
    localStorage,
    console: { log() {}, warn() {}, error() {} },
    confirm: () => true,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  vm.runInContext(`
    hydrateApp = () => Promise.resolve(true);
    renderFileStatus = () => {};
    showToast = message => { globalThis.__failedImportToasts.push(message); };
    globalThis.__failedImportToasts = [];
    globalThis.__rejectImportCommit = null;
    DB.setMany = () => new Promise((_, reject) => { globalThis.__rejectImportCommit = reject; });
    _hydrationState = 'ready';
    _activeDate = ${JSON.stringify(activeDate)};
    State.sessions = [{
      date: ${JSON.stringify(activeDate)},
      raw: ${JSON.stringify(existingRaw)},
      bodyWeight: null,
      exercises: [parseWorkoutLine(${JSON.stringify(existingRaw)})]
    }];
    globalThis.__failedImportResult = importFromText(
      '# 2026-07-01\\nSQ 5x5@100\\n',
      'broken-import.txt'
    );
  `, context);
  await flushTasks();
  assert.equal(vm.runInContext('_datasetBusy', context), true);

  elements.logInput.value = concurrentRaw;
  vm.runInContext('captureCurrentDraftSync()', context);
  vm.runInContext(`__rejectImportCommit(new Error('disk full'))`, context);
  assert.equal(await vm.runInContext('__failedImportResult', context), false);
  await flushTasks();

  assert.equal(vm.runInContext('_datasetBusy', context), false);
  assert.equal(elements.logInput.value, concurrentRaw);
  const sessions = plain(vm.runInContext('State.sessions', context));
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].date, activeDate);
  assert.equal(sessions[0].raw, existingRaw, 'failed replacement must leave the previous dataset intact');
  assert.equal(vm.runInContext(`State.pendingDrafts[${JSON.stringify(activeDate)}]`, context), concurrentRaw);
  assert.equal(
    JSON.parse(localStorage.getItem(`workout_log_recovery_v1:${activeDate}`)).raw,
    concurrentRaw,
  );
  assert.deepEqual(plain(vm.runInContext('[..._retryTimers.keys()]', context)), [activeDate]);
  assert.equal(timers.tasks.size, 1, 'the recovered edit should be retried after the failed dataset operation');
  assert.ok(
    plain(vm.runInContext('__failedImportToasts', context)).includes('Import non salvato: dati attuali intatti'),
  );
});

test('autosave commits the session and draft removal atomically before reporting success', async () => {
  const date = '2026-07-10';
  const raw = 'BP 3x10@60';
  const elements = {
    logDateInput: { value: date, max: date },
    logInput: { value: raw },
  };
  const localStorage = {
    values: new Map(),
    getItem(key) { return this.values.get(key) ?? null; },
    setItem(key, value) { this.values.set(key, String(value)); },
    removeItem(key) { this.values.delete(key); },
  };
  const document = {
    addEventListener() {},
    getElementById(id) {
      assert.ok(id in elements, `unexpected autosave element requested: ${id}`);
      return elements[id];
    },
  };
  const context = loadApp({ document, localStorage });
  vm.runInContext(`
    renderFileStatus = () => {};
    renderLogPreview = () => {};
    renderHeroStats = () => {};
    renderNeglected = () => {};
    globalThis.__workoutWrites = [];
    globalThis.__commitGate = new Promise(resolve => { globalThis.__resolveCommit = resolve; });
    DB.set = (key, value) => {
      __workoutWrites.push({ kind: 'single', values: { [key]: value } });
      return __commitGate;
    };
    DB.setMany = values => {
      __workoutWrites.push({
        kind: 'batch',
        values: Array.isArray(values) ? Object.fromEntries(values) : values
      });
      return __commitGate;
    };
    DB.mutateWorkout = (date, session, draftRaw) => {
      __workoutWrites.push({ kind: 'mutation', date, session, draftRaw });
      return __commitGate.then(() => ({ sessions: session ? [session] : [], drafts: {} }));
    };
    State.sessions = [];
    State.pendingDrafts = { [${JSON.stringify(date)}]: ${JSON.stringify(raw)} };
    _activeDate = ${JSON.stringify(date)};
    _logInputDirty = true;
    _lastSavedAt = null;
    if (typeof _hydrated !== 'undefined') _hydrated = true;
    if (typeof _hydrationState !== 'undefined') _hydrationState = 'ready';
    if (typeof captureCurrentDraftSync === 'function') captureCurrentDraftSync();
    globalThis.__autosaveResult = autosaveCommit();
  `, context);
  await flushTasks();

  const writes = plain(vm.runInContext('__workoutWrites', context));
  const workoutWrites = writes.filter(write =>
    write.kind === 'mutation' ||
    Object.hasOwn(write.values, 'sessions_v1') ||
    Object.hasOwn(write.values, 'draft_v1'));
  assert.equal(workoutWrites.length, 1, 'session and draft must not be persisted in racing transactions');
  if (workoutWrites[0].kind === 'mutation') {
    assert.equal(workoutWrites[0].date, date);
    assert.equal(workoutWrites[0].session.raw, raw);
    assert.ok(workoutWrites[0].draftRaw === null || workoutWrites[0].draftRaw === '');
  } else {
    assert.equal(workoutWrites[0].kind, 'batch');
    assert.deepEqual(
      Object.keys(workoutWrites[0].values)
        .filter(key => key === 'draft_v1' || key === 'sessions_v1')
        .sort(),
      ['draft_v1', 'sessions_v1'],
    );
  }
  assert.equal(vm.runInContext('_lastSavedAt', context), null, 'the UI must not claim success before commit');
  assert.ok(
    [...localStorage.values.values()].some(value => value.includes(raw)),
    'the synchronous emergency journal must retain the raw input while the commit is pending',
  );

  vm.runInContext('__resolveCommit()', context);
  await vm.runInContext('Promise.resolve(__autosaveResult)', context);
  await flushTasks();
  assert.ok(vm.runInContext('_lastSavedAt instanceof Date', context), 'success timestamp should be set after commit');
});

test('the Neon effort curve interpolates fractional RIR and gives zero from six', () => {
  const sfa = vm.runInContext('SFA', loadApp());
  for (const [rir, expected] of [[0, 1], [0.5, 1], [1, 1], [2, 0.9], [3, 0.75],
    [3.5, 0.65], [4, 0.55], [5, 0.30], [5.5, 0.15], [6, 0], [21, 0]]) {
    assert.ok(Math.abs(sfa.E(rir) - expected) < 1e-10, `RIR ${rir} should give ${expected}`);
  }
});

test('unmarked compounds in a marked session are presumed two reps from failure', () => {
  const ctx = loadApp();
  const sfa = vm.runInContext('SFA', ctx);
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  // Fondamentale chiuso a 1–2 dal limite senza "!", in una seduta con "!" altrove
  const bp = sfa.analyze(ctx.parseWorkoutLine('BP 3x7@45'), { marcata: true });
  for (const s of bp.sets) assert.ok(near(s.c[1], 0.9) && near(s.c[0], 0.55) && near(s.c[2], 1), plain(s.c));
  // Seduta senza nessun "!" (lo storico prima del 21/8): resta la stima prudente
  const old = sfa.analyze(ctx.parseWorkoutLine('BP 3x7@45'), { marcata: false });
  for (const s of old.sets) assert.ok(near(s.c[1], 0.75), plain(s.c));
  // Il riscaldamento non scritto con w continua a valere zero
  const ramp = sfa.analyze(ctx.parseWorkoutLine('SQ 8@32.5 + 4@45 + 2@55 + 3x7@65'), { marcata: true });
  assert.deepEqual(plain(ramp.sets.slice(0, 3).map(s => s.c[1])), [0, 0, 0]);
  assert.ok(near(ramp.total[1], 2.7));
  // Marcare l'ultima serie non abbassa mai il totale
  const marked = sfa.analyze(ctx.parseWorkoutLine('BP 3x7@45!'), { marcata: true });
  assert.ok(marked.total[1] >= bp.total[1]);
});

test('unmarked ramp-ups reflect the full exercise and preserve uncertainty near the cutoff', () => {
  const ctx = loadApp();
  const sfa = vm.runInContext('SFA', ctx);
  for (const line of [
    'SQ 12@40 + 2x12@60! + 11@60!',
    'LM 12@35 + 2x12@45! + 10@45!',
    'BP 12@30 + 13@40! + 9@40! + 7@40! + 6@40!',
  ]) {
    const first = sfa.analyze(ctx.parseWorkoutLine(line)).sets[0];
    assert.ok(first.rir[0] >= 6);
    assert.deepEqual(plain(first.c), [0, 0, 0]);
  }
  const lp = ctx.parseWorkoutLine('LP 12@60 + 12@90 + 12@120 + 10@140! + 12@120!');
  const [min, estimate, max] = sfa.analyze(lp).sets[2].c;
  assert.equal(min, 0);
  assert.ok(Math.abs(estimate - 0.35305) < 1e-5);
  assert.ok(max > estimate && max <= 1);
});

test('Scheda shows the four workouts and derives set counts from their rows', () => {
  const elements = { skSedute: {}, skMeta: {} };
  const ctx = loadApp({document: { getElementById: id => elements[id] }});
  ctx.renderScheda();
  const html = elements.skSedute.innerHTML;
  assert.deepEqual([...html.matchAll(/<strong>([^<]+)<\/strong><span>(\d+) serie/g)].map(m => [m[1], +m[2]]),
    [['Anteriore A', 16], ['Posteriore A', 16], ['Anteriore B', 16], ['Posteriore B', 16]]);
  assert.match(html, /64 serie di base per giro/);
  assert.deepEqual([...html.matchAll(/<summary class="sk-head">.*?· (Resiliente 🟡\/🟢|Pesante 🟢)<\/span>/g)].map(m => m[1]),
    ['Resiliente 🟡/🟢', 'Pesante 🟢', 'Pesante 🟢', 'Resiliente 🟡/🟢']);
  assert.match(html, /17 serie totali con questa variante/);
  assert.match(html, /<b class="sk-s">CRZ<\/b>/);
  assert.doesNotMatch(html, /<b class="sk-s">CR<\/b>/, 'il crunch con peso non va registrato come CR (inv)');
  assert.match(html, /Leg curl prono/);
  assert.match(html, /Panca inclinata con manubri/);
  assert.doesNotMatch(html, /Fase [1-4]/);
});

test('Gemini counts workouts independently of weigh-ins and includes only a distinct open draft', () => {
  const ctx = loadApp();
  const source = [
    '### BP = petto',
    '# 2026-03-31\nBW 85',
    '# 2026-03-30\nBW 70',
    ...['29', '28', '27', '26', '24', '23', '01'].map(day => '# 2026-03-' + day + '\nBP 3x10@60!!'),
    '# 2026-02-28\nBP 3x10@60!!',
  ].join('\n\n');
  ctx.data = ctx.txtToSessions(source);
  vm.runInContext(`
    todayStr = () => '2026-03-30';
    replaceSessionsInMemory(data.sessions);
    State.muscleGroups = data.muscleGroups;
    _activeDate = '2026-03-29';
    State.pendingDrafts = { [_activeDate]: 'BP 3x10@60!!', '2026-03-28': 'SQ 3x' };
  `, ctx);
  const brief = ctx.buildGeminiBrief();
  assert.deepEqual([...brief.matchAll(/^# (\S+)$/gm)].map(m => m[1]),
    ['2026-03-29', '2026-03-28', '2026-03-27', '2026-03-26', '2026-03-24']);
  assert.match(brief, /Ultimo BW: 70 kg \(2026-03-30\)/);
  assert.match(brief, /SFA 7g: 5 sed\. · Petto 15,0/);
  assert.match(brief, /SFA 30g\/sett: 7 sed\. · Petto 4,9/);
  assert.doesNotMatch(brief, /Bozza aperta|SQ 3x|85 kg/);
  vm.runInContext("State.pendingDrafts[_activeDate] = 'BP 3x'", ctx);
  assert.match(ctx.buildGeminiBrief(), /Bozza aperta \(2026-03-29\):\nBP 3x\n/);
  vm.runInContext("replaceSessionsInMemory([]); State.pendingDrafts = {}", ctx);
  const empty = ctx.buildGeminiBrief();
  assert.match(empty, /Ultimo BW: non registrato/);
  assert.match(empty, /SFA 7g: nessuna seduta/);
});

test('Gemini clipboard failures clean up the fallback field and report the actual outcome', async () => {
  const messages = [];
  let field = null;
  const ctx = loadApp({
    messages,
    document: {
      createElement: () => ({ style: {}, setAttribute() {}, select() {}, setSelectionRange() {},
        remove() { field = null; } }),
      body: { appendChild(node) { field = node; } },
      execCommand() { throw new Error('clipboard denied'); },
    },
    navigator: { clipboard: { writeText: async () => { throw new Error('clipboard denied'); } } },
  });
  vm.runInContext("showToast = message => messages.push(message)", ctx);
  await ctx.handleCopyGeminiContext();
  assert.match(messages.pop(), /Attendi/);
  vm.runInContext("_hydrationState = 'ready'", ctx);
  await ctx.handleCopyGeminiContext();
  assert.equal(field, null);
  assert.equal(messages.pop(), 'Copia non riuscita');
  let copied;
  ctx.navigator.clipboard.writeText = async text => { copied = text; };
  await ctx.handleCopyGeminiContext();
  assert.equal(copied, ctx.buildGeminiBrief());
  assert.match(messages.pop(), /Copiato/);
});

test('changing dates stores the outgoing text, restores drafts and rejects empty or future dates', async () => {
  const stored = { date: '2026-02-28', raw: 'LM 3x8@40' };
  const db = transactionalIndexedDB({ sessions_v1: [stored], draft_v1: {} });
  const elements = {
    logDateInput: { value: '2026-03-01' }, logInput: { value: 'SQ incompleto' },
    heroDay: {}, heroNum: {}, heroMonth: {}, dayNext: {},
  };
  const ctx = loadApp({
    indexedDB: db.indexedDB,
    localStorage: memoryLocalStorage(),
    document: { getElementById: id => elements[id] },
    stored,
  });
  vm.runInContext(`
    todayStr = () => '2026-03-01';
    _activeDate = todayStr();
    _hydrationState = 'ready';
    _logInputDirty = true;
    renderFileStatus = renderHeroStats = renderLogPreview = updateQaHint = () => {};
    State.sessions = normalizeStoredSessions([stored]);
    _durableRawByDate.set(stored.date, stored.raw);
  `, ctx);
  const change = value => { elements.logDateInput.value = value; ctx.handleLogDateChange(); };
  change('2026-02-28');
  assert.equal(elements.logInput.value, 'LM 3x8@40');
  assert.equal(elements.heroNum.textContent, '28');
  assert.equal(elements.dayNext.disabled, false);
  await flushTasks();
  assert.deepEqual(db.get('draft_v1'), { '2026-03-01': 'SQ incompleto' });
  for (const invalid of ['', '2026-02-30', '2026-03-02']) {
    change(invalid);
    assert.equal(elements.logDateInput.value, '2026-02-28');
    assert.equal(elements.logInput.value, 'LM 3x8@40');
  }
  change('2026-03-01');
  assert.equal(elements.logInput.value, 'SQ incompleto');
  assert.equal(elements.heroNum.textContent, '01');
  assert.equal(elements.dayNext.disabled, true);
  await flushTasks();
  assert.equal(db.get('sessions_v1')[0].raw, stored.raw);
});

test('historical hints and records only use earlier workouts, including for an empty day', () => {
  const els = {qaAbbr: {value:'BP'}, qaHint: {style:{}}};
  const ctx = loadApp({document: {getElementById: id => els[id]}});
  vm.runInContext(`
    State.sessions = txtToSessions('# 2026-02-10\\nBP 8@80\\n\\n# 2026-02-01\\nBP 8@40').sessions;
    _activeDate = '2026-02-05';
    entryRowHtml = (_item, _index, isPR) => isPR ? 'NEW_RECORD' : 'NO_RECORD';
  `, ctx);
  ctx.updateQaHint();
  assert.match(els.qaHint.innerHTML, /@40/);
  const draft = ctx.parseAllLines('BP 8@60');
  assert.match(ctx.renderPreviewEntries(draft, '2026-02-05', ''), /NEW_RECORD/);
  assert.match(ctx.renderPreviewEntries(draft, '2026-02-11', ''), /NO_RECORD/);
});

test('SFA compares the unrounded estimate with each group’s own inclusive limits', () => {
  const ctx = loadApp();
  function direction(group, value) {
    const info = ctx.gruppoInfo(group);
    return ctx.readout({...info, v:[0, value, 25]}).dir;
  }
  assert.equal(direction('petto', 8), 0);
  assert.equal(direction('petto', 12), 0);
  assert.equal(direction('petto', 12.01), 1);
  assert.equal(direction('schiena', 9.99), -1);
  assert.equal(direction('schiena', 14), 0);
  assert.equal(direction('bicipiti', 7), 0);
  assert.equal(direction('posteriore', 7), -1);
});

test('the 30-day SFA average includes an initial break if the diary already covered it', () => {
  const els = {muscleVolumeSection:{}, sfaRangeSel:{value:'30g'}};
  const ctx = loadApp({document: {getElementById: id => els[id]}});
  vm.runInContext(`
    State.sessions = txtToSessions('# ' + todayStr() + '\\nBP 3x10@40!!\\n\\n# 2020-01-01\\nBP 10@20').sessions;
    State.muscleGroups = {BP: {petto: 1}};
  `, ctx);
  ctx.renderSFA();
  assert.match(els.muscleVolumeSection.innerHTML, /media su 4,3 sett/);
  assert.match(els.muscleVolumeSection.innerHTML, /class="sfa-num">0,7</);
});

function diaryFixture(overrides = {}) {
  const elements = new Map();
  function field(id) {
    if (!elements.has(id)) elements.set(id, {
      value: '', style: {}, dataset: {}, focus() {}, setAttribute() {},
      classList: { add() {}, remove() {}, toggle() {} },
    });
    return elements.get(id);
  }
  const ctx = loadApp({
    document: { getElementById: field, querySelectorAll: () => [] },
    localStorage: memoryLocalStorage(), setTimeout: () => 1, clearTimeout() {},
    clearInterval() {}, confirm: () => true, File, ...overrides,
  });
  const run = script => vm.runInContext(script, ctx);
  run(`
    _hydrationState = 'ready';
    _activeDate = '2026-03-01';
    document.getElementById('logDateInput').value = _activeDate;
    renderLogPreview = renderHeroStats = renderFileStatus = renderNeglected = () => {};
  `);
  return { ctx, run, field };
}

test('quick-add preserves free sets, external loads and markers under both notations', () => {
  for (const inv of [false, true]) {
    const { ctx, field, run } = diaryFixture();
    run('State.exOpts.DIPS = {inv:' + inv + '}');
    field('qaAbbr').value = 'DIPS';
    for (const [reps, weight, bang] of [[9, '', false], [6, '2.5', true], [12, '1', false], [8, '5', true]]) {
      field('qaReps').value = String(reps);
      field('qaWeight').value = weight;
      ctx.handleQuickAdd(bang);
    }
    const ex = ctx.parseWorkoutLine(field('logInput').value);
    assert.deepEqual(plain(ex.segments.map(s => [s.reps, s.weight, s.bang])), [
      [9, null, null], [6, 2.5, '!'], [12, 1, null], [8, 5, '!'],
    ]);
    assert.equal(ex.volume, 67);
  }
  const { ctx } = diaryFixture();
  assert.deepEqual(plain(ctx.parseWorkoutLine('BP 10! + 8 @60!').segments.map(s => s.bang)), ['!', '!']);
  assert.deepEqual(plain(ctx.parseWorkoutLine('BP 10 + 8 @60').segments.map(s => s.weight)), [60, 60]);
});

test('SFA is invariant across adjacent lines in the report, detail and weekly totals', () => {
  const { run } = diaryFixture();
  const result = run(`
    const joined = parseAllLines('BP 12@30 + 8@60!');
    const split = parseAllLines('BP 12@30\\nBP 8@60!');
    State.muscleGroups = { BP: {petto: 1} };
    const tally = exercises => SFA.forSessions([{ date: '2026-03-01', exercises }], State.muscleGroups);
    const rows = SFA.sessionRows(split, State.muscleGroups, taraDi);
    State.contoAperto = 'BP#0';
    ({
      joined: tally(joined), split: tally(split), credits: rows.map(r => r.total[1]),
      html: renderPreviewEntries(split, '2026-03-01', ''),
      separate: SFA.sessionRows([split[0], parseWorkoutLine('SQ 8@60'), split[1]], State.muscleGroups)[0].total[1]
    })
  `);
  assert.deepEqual(plain(result.joined), plain(result.split));
  assert.deepEqual(plain(result.credits), [0, 1]);
  assert.match(result.html, /ceduto a 8@60/);
  assert.ok(result.separate > 0);
});

test('export uses the visible revision during the gesture and restores incomplete drafts', async () => {
  let shared;
  const { ctx, field, run } = diaryFixture({
    navigator: { canShare: () => true, share({ files }) { shared = files[0]; return Promise.resolve(); } },
  });
  run("State.pendingDrafts['2026-02-27'] = 'SQ 3x\\n// appunto';");
  field('logInput').value = 'BP 3x8@60';
  ctx.captureCurrentDraftSync();
  const exporting = ctx.handleDownloadFile();
  assert.ok(shared, 'share must start before yielding the user gesture');
  await exporting;
  const snapshot = await shared.text();
  const parsed = ctx.txtToSessions(snapshot);
  assert.equal(parsed.sessions[0].raw, 'BP 3x8@60');
  assert.equal(parsed.drafts['2026-02-27'], 'SQ 3x\n// appunto');
  let writes;
  ctx.recordImport = values => { writes = values; };
  run('DB.setMany = async values => recordImport(values)');
  assert.equal(await ctx.importFromText(snapshot, 'copia.txt'), true);
  assert.equal(writes.draft_v1['2026-02-27'], parsed.drafts['2026-02-27']);
  assert.equal(run("State.pendingDrafts['2026-02-27']"), parsed.drafts['2026-02-27']);
  for (const invalid of ['2026-02-30', '2026-2-2', '2026-02-01x']) {
    assert.throws(() => ctx.txtToSessions('# ' + invalid + '\nBP 3x8@60\n\n# 2026-02-28\nSQ 3x8@65'), /Data non valida/);
  }
});

test('a slow linked file and all queued writes keep their original contents and destination', async () => {
  const { ctx, run } = diaryFixture();
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const first = new Promise(resolve => { started = resolve; });
  const writes = [];
  function file(name, slow) {
    return { name, async createWritable() {
      if (slow) { started(); await gate; }
      return { async write(content) { writes.push([name, content]); }, async close() {} };
    } };
  }
  ctx.fileA = file('A', true);
  ctx.fileB = file('B', false);
  run("State.fileHandle = fileA; State.sessions = [{date: _activeDate, raw: 'BP 8@60'}]");
  const a = ctx.queueFsSave();
  await first;
  run("State.sessions = [{date: _activeDate, raw: 'BP 9@60'}]");
  const queued = ctx.queueFsSave();
  run('DB.setMany = async () => {}');
  await ctx.handleNewFile();
  run('State.fileHandle = fileB');
  const b = ctx.queueFsSave();
  release();
  await Promise.all([a, queued, b]);
  assert.deepEqual(writes.map(([name, txt]) => [name, txt.trim()]), [
    ['A', '# 2026-03-01\nBP 8@60'], ['A', '# 2026-03-01\nBP 9@60'], ['B', ''],
  ]);
});

test('failure of an older save cannot roll back a newer recovery entry after leaving the date', async () => {
  const { ctx, run, field } = diaryFixture();
  let reject;
  ctx.saveGate = new Promise((resolve, fail) => { reject = fail; });
  run('DB.mutateWorkout = () => saveGate');
  field('logInput').value = 'BP 8@60';
  ctx.captureCurrentDraftSync();
  const older = ctx.autosaveCommit();
  await flushTasks();
  field('logInput').value += '\nSQ 8@65';
  ctx.captureCurrentDraftSync();
  run("_activeDate = '2026-03-02'");
  field('logInput').value = '';
  reject(new Error('quota'));
  assert.equal(await older, false);
  assert.equal(run("getRecoveryJournal()['2026-03-01'].raw"), 'BP 8@60\nSQ 8@65');
  assert.equal(run("State.pendingDrafts['2026-03-01']"), 'BP 8@60\nSQ 8@65');
});

test('browsing a thousand days writes nothing and a normal edit writes only its own session', async () => {
  const records = Array.from({length: 1000}, (_, i) => ({
    date: new Date(Date.UTC(2026, 1, 28 - i)).toISOString().slice(0, 10), raw: 'BP 8@60',
  }));
  const db = transactionalIndexedDB({sessions_v1: records, draft_v1: {}});
  const { ctx, run, field } = diaryFixture({ indexedDB: db.indexedDB });
  await run("DB.getMany([CONFIG.SESSIONS]).then(v => { replaceSessionsInMemory(normalizeStoredSessions(v[CONFIG.SESSIONS])); State.sessions.forEach(s => _durableRawByDate.set(s.date, s.raw)); })");
  for (const date of ['2026-02-28', '2026-03-01', '2026-02-27']) {
    field('logDateInput').value = date;
    ctx.handleLogDateChange();
  }
  await flushTasks();
  assert.deepEqual(db.writes, []);
  const other = run("getSessByDate().get('2026-02-28')");
  field('logInput').value = 'BP 10@60';
  ctx.captureCurrentDraftSync();
  await ctx.autosaveCommit();
  assert.deepEqual(db.writes.filter(([store]) => store === 'sessions_by_date'), [['sessions_by_date', '2026-02-27']]);
  assert.equal(other, run("getSessByDate().get('2026-02-28')"));
  field('logInput').value += '\nSQ 3x';
  ctx.captureCurrentDraftSync();
  db.writes.length = 0;
  await ctx.stashCurrentDraft();
  assert.deepEqual(db.writes, [['kv', 'draft_v1']]);
});

test('reading a saved draft leaves the journal and the database untouched', async () => {
  const localStorage = memoryLocalStorage();
  const { ctx, run, field } = diaryFixture({localStorage});
  let writes = 0;
  const original = localStorage.setItem.bind(localStorage);
  localStorage.setItem = (...args) => { writes++; return original(...args); };
  ctx.unexpectedMutation = () => assert.fail('reading a draft started a database mutation');
  run(`
    DB.mutateWorkout = unexpectedMutation;
    _durableDraftRawByDate.set(_activeDate, 'SQ 3x');
    State.pendingDrafts[_activeDate] = 'SQ 3x';
    _logInputDirty = true;
  `);
  field('logInput').value = 'SQ 3x';
  field('logDateInput').value = '2026-02-28';
  ctx.handleLogDateChange();
  await flushTasks();
  assert.equal(writes, 0);
});

test('legacy annotated dates remain readable and invalid headers fail before replacement', async () => {
  const { ctx, run } = diaryFixture({console: {error() {}, warn() {}}});
  const old = 'BP 3x8@60';
  run("State.sessions = [{date: '2026-02-28', raw:'BP 3x8@60'}]");
  ctx.rejectWrite = () => assert.fail('invalid import wrote to storage');
  run('DB.setMany = rejectWrite');
  const valid = '# 2026-02-28 Sabato\n' + old;
  assert.equal(ctx.txtToSessions(valid).sessions[0].raw, old);
  assert.equal(await ctx.importFromText(valid + '\n# 2026-02-30\nSQ 8@65', 'rotto.txt'), false);
  assert.equal(run('State.sessions[0].raw'), old);
});
