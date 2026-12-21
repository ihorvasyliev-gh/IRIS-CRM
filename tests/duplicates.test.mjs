import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  duplicateQuery,
  findIrisBatch,
  findIrisDuplicates,
  findIrisRegistrations,
  irisFormInfo,
  isStrongMatch,
  isLinkableMatch,
  openIrisIntervention,
  openIrisInterventionForRecord,
  openIrisNewForm,
  openIrisRecord,
  phoneTail,
} from '../extension/lib.js';

// An individual's form in IRIS: labelled fields over contact attributes, and the contacts IRIS would return.
function fakeForm({ labels, rows = [], id = '', formType = 1, primaryName = '' }) {
  const queries = [];
  const controls = labels.map(([label, name, value = '']) => ({
    getLabel: () => label,
    getAttribute: () => (name ? { getName: () => name, getValue: () => value } : null),
  }));
  const Xrm = {
    Page: {
      ui: { controls: { get: () => controls }, getFormType: () => formType },
      data: {
        entity: {
          getEntityName: () => 'contact',
          getId: () => id,
          getPrimaryAttributeValue: () => primaryName,
        },
      },
      getAttribute: () => null,
    },
    Utility: {
      getEntityMetadata: async () => ({ PrimaryIdAttribute: 'contactid', PrimaryNameAttribute: 'fullname' }),
      getGlobalContext: () => ({ getClientUrl: () => 'https://sicap.crm4.dynamics.com' }),
    },
    WebApi: {
      retrieveMultipleRecords: async (entity, options) => {
        queries.push(`${entity}${options}`);
        return { entities: rows };
      },
    },
  };
  return { Xrm, queries };
}

async function inPage(Xrm, fn) {
  const saved = { window: globalThis.window, location: globalThis.location };
  globalThis.window = { Xrm };
  globalThis.location = { search: '?appid=app-1&pagetype=entityrecord', origin: 'https://sicap.crm4.dynamics.com' };
  try {
    return await fn();
  } finally {
    Object.assign(globalThis, saved);
  }
}

const INDIVIDUAL = [['First Name', 'firstname'], ['Last Name', 'lastname'], ['Email', 'emailaddress1'], ['Mobile No.', 'mobilephone'], ['Date of Birth', 'birthdate'], ['Timeline', null]];
const ANNA = { first_name: ' Anna ', last_name: 'Kowalska', email: 'anna@x.ie', phone: '+353 87 123 4567', dob: '1990-04-23' };

test('phone tail and the query from a student', () => {
  assert.equal(phoneTail('+353 87 123 4567'), '1234567');
  assert.equal(phoneTail('12'), '');
  assert.deepEqual(duplicateQuery(ANNA), { first: 'Anna', last: 'Kowalska', email: 'anna@x.ie', phoneTail: '1234567', dob: '1990-04-23' });
  assert.equal(duplicateQuery({ first_name: 'A', dob: 'junk' }).dob, '');
});

test('which form is open (including recordId, recordName, irisId, recordUrl, and learned schemas)', async () => {
  assert.equal((await inPage(undefined, () => irisFormInfo())).kind, 'none');
  assert.equal((await inPage({}, () => irisFormInfo())).kind, 'page');
  const expectedSchema = {
    entity: 'contact',
    f: { first: 'firstname', last: 'lastname', email: 'emailaddress1', phone: 'mobilephone', dob: 'birthdate', irisId: null },
  };
  assert.deepEqual(await inPage(fakeForm({ labels: INDIVIDUAL }).Xrm, () => irisFormInfo()), {
    kind: 'individual', isNew: true, entity: 'contact', recordId: '', recordName: '', individualSchema: expectedSchema,
  });
  // Saved individual where primary name is just a human name (not misread as an irisId).
  const savedInd = fakeForm({ labels: INDIVIDUAL, id: '{ABC-123}', formType: 2, primaryName: 'Anna Kowalska' }).Xrm;
  assert.deepEqual(await inPage(savedInd, () => irisFormInfo()), {
    kind: 'individual',
    isNew: false,
    entity: 'contact',
    recordId: 'abc-123',
    recordName: 'Anna Kowalska',
    recordUrl: 'https://sicap.crm4.dynamics.com/main.aspx?appid=app-1&pagetype=entityrecord&etn=contact&id=abc-123',
    individualSchema: expectedSchema,
  });
  // Saved individual with explicit Individual ID field (as in IRIS SICAP).
  const withIrisId = fakeForm({
    labels: [
      ['Individual ID', 'sic_individualid', '26/17-1/00987'],
      ['First Name', 'firstname', 'Ahmed'],
      ['Last Name', 'lastname', 'Hirsi'],
      ['Email', 'emailaddress1', 'ahmed@gmail.com'],
      ['Mobile No.', 'mobilephone', '0872558645'],
      ['Date of Birth', 'birthdate', ''],
    ],
    id: '{DEF-456}',
    formType: 2,
    primaryName: '26/17-1/00987',
  }).Xrm;
  const infoWithId = await inPage(withIrisId, () => irisFormInfo());
  assert.equal(infoWithId.irisId, '26/17-1/00987');
  assert.equal(infoWithId.recordUrl, 'https://sicap.crm4.dynamics.com/main.aspx?appid=app-1&pagetype=entityrecord&etn=contact&id=def-456');
  assert.deepEqual(infoWithId.formPerson, { first: 'Ahmed', last: 'Hirsi', email: 'ahmed@gmail.com', phone: '0872558645' });
  assert.equal(infoWithId.individualSchema.f.irisId, 'sic_individualid');

  const intervention = fakeForm({ labels: [['Action', 'a'], ['Intervention Type', 'b']], formType: 2, id: '{INT-1}' }).Xrm;
  assert.deepEqual(await inPage(intervention, () => irisFormInfo()), {
    kind: 'intervention', isNew: false, entity: 'contact', recordId: 'int-1', recordName: '',
  });
  // On an intervention form with knownIndividualEntity, irisFormInfo also learns registrationSchema.
  const { Xrm: regXrm } = registrationForm();
  const regInfo = await inPage(regXrm, () => irisFormInfo('contact'));
  assert.equal(regInfo.kind, 'intervention');
  assert.deepEqual(regInfo.registrationSchema, {
    entity: 'sic_intervention',
    individual: 'sic_individualid',
    type: 'sic_type',
    oneToOne: 7,
    notes: 'sic_notes',
    date: 'sic_date',
  });
  assert.equal((await inPage(fakeForm({ labels: [['Name', 'n']] }).Xrm, () => irisFormInfo())).kind, 'other');
  // Whose intervention it is, so another person's is never filled.
  const linked = fakeForm({
    labels: [['Intervention Type', 'b'], ['Action', 'a', [{ id: '{ACT-1}', name: 'Action', entityType: 'sic_action' }]], ['Individual', 'i', [{ id: '{ABC-123}', name: '26/17-1/00987', entityType: 'contact' }]]],
  }).Xrm;
  const linkedInfo = await inPage(linked, () => irisFormInfo('contact'));
  assert.deepEqual([linkedInfo.isNew, linkedInfo.linkedId, linkedInfo.linkedName], [true, 'abc-123', '26/17-1/00987']);
});

test('duplicates: searched by the form\'s own fields, matched, linked, extracts irisId, and flags current open record', async () => {
  const rows = [
    { contactid: 'c1', fullname: '26/17-1/00987', firstname: 'Anna', lastname: 'Kowalska', emailaddress1: 'ANNA@x.ie', mobilephone: '087 123 4567', birthdate: '1990-04-23' },
    { contactid: 'c2', fullname: 'Anna Kowalska', firstname: 'Anna', lastname: 'Kowalska', emailaddress1: 'other@x.ie', mobilephone: '0861111111', birthdate: '1985-01-01' },
    { contactid: 'self', fullname: 'This form', firstname: 'Anna', lastname: 'Kowalska' },
    { contactid: 'c3', fullname: 'Phone lookalike', firstname: 'Bob', lastname: 'B', mobilephone: '0851234567999' },
  ];
  const { Xrm, queries } = fakeForm({ labels: INDIVIDUAL, rows, id: '{SELF}' });
  const result = await inPage(Xrm, () => findIrisDuplicates(duplicateQuery(ANNA)));
  assert.equal(result.ok, true);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /^contact\?\$select=contactid,fullname,firstname,lastname,emailaddress1,mobilephone,birthdate&/);
  assert.match(queries[0], /emailaddress1 eq 'anna@x\.ie' or contains\(mobilephone,'1234567'\) or contains\(mobilephone,'123 4567'\) or \(firstname eq 'Anna' and lastname eq 'Kowalska'\)/);
  assert.deepEqual(result.matches.map((m) => [m.name, m.irisId, m.fullName, m.why, m.isCurrent, m.entity]), [
    ['26/17-1/00987', '26/17-1/00987', 'Anna Kowalska', ['email', 'phone', 'name', 'date of birth'], false, 'contact'],
    ['Anna Kowalska', '', 'Anna Kowalska', ['name'], false, 'contact'],
    ['This form', '', 'Anna Kowalska', ['name'], true, 'contact'],
  ]);
  assert.equal(result.matches[0].url, 'https://sicap.crm4.dynamics.com/main.aspx?appid=app-1&pagetype=entityrecord&etn=contact&id=c1');
  assert.deepEqual(result.schema, {
    entity: 'contact',
    f: { first: 'firstname', last: 'lastname', email: 'emailaddress1', phone: 'mobilephone', dob: 'birthdate', irisId: null },
  });
  assert.equal(isStrongMatch(result.matches[0]), true);
  assert.equal(isStrongMatch(result.matches[1]), false);
  assert.equal(isStrongMatch({ why: ['name', 'date of birth'] }), true);

  // Also works from a non-form IRIS page when cached schema is passed.
  const listPageXrm = {
    Utility: Xrm.Utility,
    WebApi: Xrm.WebApi,
  };
  const fromList = await inPage(listPageXrm, () => findIrisDuplicates(duplicateQuery(ANNA), result.schema));
  assert.equal(fromList.ok, true);
  assert.equal(fromList.matches.length, 3);
  assert.equal(fromList.matches[0].irisId, '26/17-1/00987');
  assert.ok(fromList.matches.every((m) => m.isCurrent === false));
});

test('findIrisBatch: matches multiple students in one WebApi call with strong-match safety', async () => {
  const rows = [
    { contactid: 'r1', fullname: '26/17-1/00987', sic_id: '26/17-1/00987', firstname: 'Ahmed', lastname: 'Hirsi', emailaddress1: 'ahmed@gmail.com', mobilephone: '0872558645', birthdate: '1992-05-10' },
    { contactid: 'r2', fullname: '26/17-1/00111', sic_id: '26/17-1/00111', firstname: 'Dup', lastname: 'Person', emailaddress1: 'dup@x.ie', mobilephone: '0861112222', birthdate: '1988-01-01' },
    { contactid: 'r3', fullname: '26/17-1/00112', sic_id: '26/17-1/00112', firstname: 'Dup', lastname: 'Person', emailaddress1: 'dup@x.ie', mobilephone: '0861112222', birthdate: '1988-01-01' },
    { contactid: 'r4', fullname: '26/17-1/00555', sic_id: '26/17-1/00555', firstname: 'John', lastname: 'Smith', emailaddress1: 'other@x.ie', mobilephone: '0850000000', birthdate: '1970-01-01' },
  ];
  const { Xrm, queries } = fakeForm({ labels: INDIVIDUAL, rows });
  const listPageXrm = { Utility: Xrm.Utility, WebApi: Xrm.WebApi };
  const schema = {
    entity: 'contact',
    f: { first: 'firstname', last: 'lastname', email: 'emailaddress1', phone: 'mobilephone', dob: 'birthdate', irisId: 'sic_id' },
  };
  const batch = [
    { studentId: 'stu-1', ...duplicateQuery({ first_name: 'Ahmed', last_name: 'Hirsi', email: 'ahmed@gmail.com', phone: '+353872558645', dob: '1992-05-10' }) },
    { studentId: 'stu-dup', ...duplicateQuery({ first_name: 'Dup', last_name: 'Person', email: 'dup@x.ie', phone: '', dob: '' }) },
    { studentId: 'stu-weak', ...duplicateQuery({ first_name: 'John', last_name: 'Smith', email: 'john@x.ie', phone: '', dob: '1995-02-02' }) },
    { studentId: 'stu-none', ...duplicateQuery({ first_name: 'Nobody', last_name: 'Here', email: 'none@x.ie', phone: '', dob: '' }) },
  ];
  const res = await inPage(listPageXrm, () => findIrisBatch(batch, schema));
  assert.equal(res.ok, true);
  assert.equal(queries.length, 1);
  assert.equal(res.results.length, 4);
  assert.equal(res.results[0].strongMatches.length, 1);
  assert.equal(res.results[0].strongMatches[0].irisId, '26/17-1/00987');
  assert.match(res.results[0].strongMatches[0].url, /id=r1$/);
  // Two strong matches returned so bulk sync skips ambiguous records.
  assert.equal(res.results[1].strongMatches.length, 2);
  // Same name with different DOB/email/phone is NOT a strong match.
  assert.equal(res.results[2].strongMatches.length, 0);
  assert.equal(res.results[3].strongMatches.length, 0);
});

test('duplicates: quotes escaped, no form, not an individual form, IRIS error', async () => {
  const { Xrm, queries } = fakeForm({ labels: INDIVIDUAL });
  await inPage(Xrm, () => findIrisDuplicates({ first: "Ann'a", last: "O'Brien", email: '', phoneTail: '', dob: '' }));
  assert.match(queries[0], /firstname eq 'Ann''a' and lastname eq 'O''Brien'/);
  assert.deepEqual(await inPage(undefined, () => findIrisDuplicates(duplicateQuery(ANNA))), { ok: false, error: 'no-form' });
  const other = fakeForm({ labels: [['Action', 'a']] }).Xrm;
  assert.deepEqual(await inPage(other, () => findIrisDuplicates(duplicateQuery(ANNA))), { ok: false, error: 'not-individual' });
  const broken = fakeForm({ labels: INDIVIDUAL }).Xrm;
  broken.WebApi.retrieveMultipleRecords = async () => { throw new Error('Access denied'); };
  assert.deepEqual(await inPage(broken, () => findIrisDuplicates(duplicateQuery(ANNA))), { ok: false, error: 'Access denied' });
});

// A saved individual's form that can open other forms.
function individualForm({ first = 'Anna', last = 'Kowalska', id = '{C1}', relationships = [] } = {}) {
  const opened = [];
  const values = { 'First Name': first, 'Last Name': last };
  const controls = Object.entries(values).map(([label, v]) => ({ getLabel: () => label, getAttribute: () => ({ getValue: () => v }) }));
  const Xrm = {
    Page: {
      ui: { controls: { get: () => controls } },
      data: { entity: { getEntityName: () => 'contact', getId: () => id, getPrimaryAttributeValue: () => `${first} ${last}` } },
    },
    Utility: { getGlobalContext: () => ({ getClientUrl: () => 'https://sicap.crm4.dynamics.com' }) },
    Navigation: { openForm: (options) => { opened.push(options); return new Promise(() => {}); } },
  };
  const fetches = [];
  const fetch = async (url) => { fetches.push(url); return { json: async () => ({ value: relationships.map((e) => ({ ReferencingEntity: e })) }) }; };
  return { Xrm, opened, fetches, fetch };
}

async function withFetch(fetch, fn) {
  const saved = globalThis.fetch;
  globalThis.fetch = fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = saved;
  }
}

test('openIrisRecord & openIrisNewForm navigate inside IRIS', async () => {
  const form = individualForm();
  assert.deepEqual(await inPage(form.Xrm, () => openIrisRecord('contact', '{C99}')), { ok: true });
  assert.deepEqual(form.opened[0], { entityName: 'contact', entityId: 'C99' });
  assert.deepEqual(await inPage(form.Xrm, () => openIrisRecord('contact', '')), { ok: false, error: 'missing-id' });
  assert.deepEqual(await inPage(undefined, () => openIrisRecord('contact', 'C99')), { ok: false, error: 'no-iris' });

  assert.deepEqual(await inPage(form.Xrm, () => openIrisNewForm('contact')), { ok: true });
  assert.deepEqual(form.opened[1], { entityName: 'contact' });
});

test('new intervention from an individual: the known table, linked to the individual', async () => {
  const form = individualForm();
  const result = await inPage(form.Xrm, () => openIrisIntervention('sic_intervention', { first: 'anna', last: 'KOWALSKA' }));
  assert.deepEqual(result, { ok: true, entity: 'sic_intervention', name: 'Anna Kowalska' });
  assert.deepEqual(form.opened, [{ entityName: 'sic_intervention', createFromEntity: { entityType: 'contact', id: 'C1', name: 'Anna Kowalska' } }]);
});

test('new intervention directly from any IRIS page via openIrisInterventionForRecord', async () => {
  const form = individualForm({ relationships: ['sic_individualintervention'] });
  const listPageXrm = { Utility: form.Xrm.Utility, Navigation: form.Xrm.Navigation };
  const direct = await inPage(listPageXrm, () => openIrisInterventionForRecord('sic_intervention', 'contact', '{C1}', 'Anna Kowalska'));
  assert.deepEqual(direct, { ok: true, entity: 'sic_intervention', name: 'Anna Kowalska' });
  assert.deepEqual(form.opened[0], { entityName: 'sic_intervention', createFromEntity: { entityType: 'contact', id: 'C1', name: 'Anna Kowalska' } });

  // Also looks up the intervention table when unknown.
  const discovered = await withFetch(form.fetch, () =>
    inPage(listPageXrm, () => openIrisInterventionForRecord(null, 'contact', 'C1', 'Anna Kowalska')));
  assert.equal(discovered.ok, true);
  assert.equal(discovered.entity, 'sic_individualintervention');
  assert.deepEqual(await inPage(undefined, () => openIrisInterventionForRecord('x', 'contact', 'C1', 'A')), { ok: false, error: 'no-iris' });
});

test('new intervention: the table looked up among those pointing at individuals', async () => {
  const form = individualForm({ relationships: ['annotation', 'sic_individualintervention', 'sic_interventionnote', 'sic_individualintervention'] });
  const result = await withFetch(form.fetch, () => inPage(form.Xrm, () => openIrisIntervention(null, null)));
  assert.equal(result.entity, 'sic_individualintervention');
  assert.match(form.fetches[0], /EntityDefinitions\(LogicalName='contact'\)\/OneToManyRelationships/);
  const unclear = individualForm({ relationships: ['a_intervention', 'b_intervention'] });
  assert.deepEqual(await withFetch(unclear.fetch, () => inPage(unclear.Xrm, () => openIrisIntervention(null, null))), { ok: false, error: 'unknown-entity' });
  assert.equal(unclear.opened.length, 0);
});

test('new intervention: refused for another person, an unsaved form, no form', async () => {
  const zoe = individualForm({ first: 'Zoë', last: "O'Neill" });
  assert.equal((await inPage(zoe.Xrm, () => openIrisIntervention('x', { first: 'Zoe', last: 'ONeill' }))).ok, true);
  const other = individualForm();
  assert.deepEqual(await inPage(other.Xrm, () => openIrisIntervention('x', { first: 'Olena', last: 'Kowalska' })), { ok: false, error: 'other-person', name: 'Anna Kowalska' });
  assert.equal(other.opened.length, 0);
  const unsaved = individualForm({ id: '' });
  assert.deepEqual(await inPage(unsaved.Xrm, () => openIrisIntervention('x', null)), { ok: false, error: 'unsaved' });
  assert.deepEqual(await inPage(undefined, () => openIrisIntervention('x', null)), { ok: false, error: 'no-form' });
});

// A new intervention form opened from an individual, and the interventions IRIS already has.
function registrationForm({ individual = { id: '{C1}', name: 'Anna Kowalska', entityType: 'contact' }, rows = [] } = {}) {
  const attr = (name, value, options) => ({ getName: () => name, getValue: () => value, getOptions: () => options || [] });
  const controls = [
    ['Action', attr('sic_actionid', [{ id: 'a', name: '(2026) 09', entityType: 'sic_action' }])],
    ['Individual', attr('sic_individualid', individual ? [individual] : null)],
    ['Intervention Type', attr('sic_type', null, [{ value: 7, text: 'One-to-one meeting' }, { value: 8, text: 'Labour market related course' }])],
    ['Date of Intervention', attr('sic_date', null)],
    ['Case Notes', attr('sic_notes', null)],
  ].map(([label, a]) => ({ getLabel: () => label, getAttribute: () => a }));
  const queries = [];
  const Xrm = {
    Page: { ui: { controls: { get: () => controls } }, data: { entity: { getEntityName: () => 'sic_intervention', getId: () => '' } } },
    Utility: {
      getEntityMetadata: async () => ({ PrimaryIdAttribute: 'sic_interventionid', PrimaryNameAttribute: 'sic_name' }),
      getGlobalContext: () => ({ getClientUrl: () => 'https://sicap.crm4.dynamics.com' }),
    },
    WebApi: { retrieveMultipleRecords: async (entity, options) => { queries.push(`${entity}${options}`); return { entities: rows }; } },
  };
  return { Xrm, queries };
}

test('registrations: an earlier "Reg" one-to-one of the same individual is found (and reusable via cached schema)', async () => {
  const rows = [
    { sic_interventionid: 'i1', sic_notes: 'Reg', sic_date: '2026-03-12' },
    { sic_interventionid: 'i2', sic_notes: 'Outcome: working', sic_date: '2026-06-01' },
    { sic_interventionid: 'i3', sic_notes: ' registration meeting', sic_date: '2026-04-01T23:00:00Z' },
  ];
  const { Xrm, queries } = registrationForm({ rows });
  const result = await inPage(Xrm, () => findIrisRegistrations('contact'));
  assert.equal(result.ok, true);
  assert.equal(result.name, 'Anna Kowalska');
  assert.equal(queries[0], 'sic_intervention?$select=sic_interventionid,sic_type,sic_notes,sic_date&$filter=_sic_individualid_value eq C1 and sic_type eq 7&$top=20');
  assert.deepEqual(result.matches.map((m) => [m.id, m.entity, m.notes]), [
    ['i1', 'sic_intervention', 'Reg'],
    ['i3', 'sic_intervention', 'registration meeting'],
  ]);
  assert.equal(result.matches[0].date, '2026-03-12');
  assert.match(result.matches[0].url, /etn=sic_intervention&id=i1$/);

  // Also works from any IRIS page using the cached schema + individualId.
  const listPageXrm = { Utility: Xrm.Utility, WebApi: Xrm.WebApi };
  const cached = await inPage(listPageXrm, () => findIrisRegistrations('contact', result.schema, 'C1'));
  assert.equal(cached.ok, true);
  assert.equal(cached.matches.length, 2);
});

test('registrations: no individual on the form, unknown table, not an intervention', async () => {
  assert.deepEqual(await inPage(registrationForm({ individual: null }).Xrm, () => findIrisRegistrations('contact')), { ok: false, error: 'no-individual' });
  assert.deepEqual(await inPage(registrationForm().Xrm, () => findIrisRegistrations(null)), { ok: false, error: 'no-individual' });
  assert.deepEqual(await inPage(fakeForm({ labels: INDIVIDUAL }).Xrm, () => findIrisRegistrations('contact')), { ok: false, error: 'not-intervention' });
});

test('isLinkableMatch: only a name match plus email, phone or birth date is linked automatically', () => {
  assert.equal(isLinkableMatch({ why: ['email', 'name'] }), true);
  assert.equal(isLinkableMatch({ why: ['phone', 'name'] }), true);
  assert.equal(isLinkableMatch({ why: ['name', 'date of birth'] }), true);
  // A parent and a child often share one email or phone
  assert.equal(isLinkableMatch({ why: ['email'] }), false);
  assert.equal(isLinkableMatch({ why: ['phone'] }), false);
  assert.equal(isLinkableMatch({ why: ['email', 'phone'] }), false);
  assert.equal(isLinkableMatch({ why: ['name'] }), false);
  assert.equal(isLinkableMatch({}), false);
});
