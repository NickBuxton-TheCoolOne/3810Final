'use strict';
// Route tests for js/api/auth.js (POST /api/auth/login, AC-17). No live SQL Server or Redis:
// the db and queue modules are mocked, and each test scripts what the fake SQL returns.

process.env.SESSION_SECRET = 'test-secret';

jest.mock('../config/db', () => ({
  sql: { NVarChar: jest.fn(() => 'nvarchar') },
  getPool: jest.fn(),
  closePool: jest.fn().mockResolvedValue(),
}));
jest.mock('../config/queue', () => ({
  getRoundResolutionQueue: jest.fn(),
  closeQueue: jest.fn().mockResolvedValue(),
}));

const db = require('../config/db');
const { hashPassword, readToken } = require('../api/authTokens');
const { buildApp } = require('../server');

const hostId = '11111111-1111-4111-8111-111111111111';
const adminId = '33333333-3333-4333-8333-333333333333';
const password = 'correct horse';

// Fake SQL: every query takes the next scripted result (an object, or an Error to throw).
global.fakeSql = {
  results: [],
  queries: [],
  makeRequest() {
    const inputs = {};
    const req = {
      input: jest.fn((name, type, value) => { inputs[name] = value; return req; }),
      query: jest.fn(async (text) => {
        global.fakeSql.queries.push({ text, inputs });
        const next = global.fakeSql.results.shift();
        if (next instanceof Error) throw next;
        return next;
      }),
    };
    return req;
  },
};

let app;
let passwordHash;

beforeAll(async () => {
  passwordHash = await hashPassword(password);
  db.getPool.mockResolvedValue({ request: () => global.fakeSql.makeRequest() });
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  global.fakeSql.results = [];
  global.fakeSql.queries = [];
});

const login = (payload) => app.inject({ method: 'POST', url: '/api/auth/login', payload });
const account = (overrides = {}) => ({
  staffAccountId: hostId, username: 'hostOne', passwordHash, role: 'host', isActive: true, ...overrides,
});

describe('POST /api/auth/login', () => {
  // Rows are built inside the test: passwordHash is only set once beforeAll has run.
  test.each([
    ['a host', {}],
    ['an admin', { staffAccountId: adminId, username: 'adminOne', role: 'admin' }],
  ])('200 for %s with the right password', async (_label, overrides) => {
    const row = account(overrides);
    global.fakeSql.results.push({ recordset: [row] });
    const res = await login({ username: row.username, password });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.staff).toEqual({
      staffId: row.staffAccountId, username: row.username, role: row.role, isActive: true,
    });
    expect(JSON.stringify(body)).not.toContain(passwordHash);
    // The token is a staff token for this account. Its role is looked up on each request,
    // not trusted from the token, so a role change or disable takes effect at once.
    const claims = readToken(body.token);
    expect(claims).toMatchObject({ kind: 'staff', staffAccountId: row.staffAccountId });
    expect(claims.role).toBeUndefined();
  });

  test('looks the user up with a parameter, not by building SQL from the input', async () => {
    global.fakeSql.results.push({ recordset: [] });
    await login({ username: "x' OR 1=1 --", password });
    const { text, inputs } = global.fakeSql.queries[0];
    expect(text).toContain('@username');
    expect(text).not.toContain('OR 1=1');
    expect(inputs.username).toBe("x' OR 1=1 --");
  });

  describe('401 with the same body whatever the reason (AC-17)', () => {
    // null = no such account; otherwise overrides for the stored account row.
    const cases = [
      ['unknown username', null, password],
      ['wrong password', {}, 'wrong password'],
      ['disabled account, right password', { isActive: false }, password],
      ['disabled admin, right password', { role: 'admin', isActive: false }, password],
    ];

    test.each(cases)('%s', async (_label, overrides, tryPassword) => {
      global.fakeSql.results.push({ recordset: overrides ? [account(overrides)] : [] });
      const res = await login({ username: 'hostOne', password: tryPassword });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({
        statusCode: 401, error: 'Unauthorized', message: 'Invalid username or password.',
      });
    });
  });

  test('401 when the stored hash is not in the expected format', async () => {
    global.fakeSql.results.push({ recordset: [account({ passwordHash: 'plaintext' })] });
    const res = await login({ username: 'hostOne', password: 'plaintext' });
    expect(res.statusCode).toBe(401);
  });

  test.each([
    ['a missing password', { username: 'hostOne' }],
    ['a missing username', { password }],
    ['an empty username', { username: '', password }],
    ['an unknown field', { username: 'hostOne', password, role: 'admin' }],
  ])('400 for %s, without touching the database', async (_label, payload) => {
    const res = await login(payload);
    expect(res.statusCode).toBe(400);
    expect(global.fakeSql.queries).toHaveLength(0);
  });

  test('500 on a database error', async () => {
    global.fakeSql.results.push(new Error('connection lost'));
    const res = await login({ username: 'hostOne', password });
    expect(res.statusCode).toBe(500);
  });
});
