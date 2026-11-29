'use strict';
// Route tests for js/api/leaderboard.js. No live SQL Server or Redis: the db and queue
// modules are mocked, and each test scripts what the fake SQL returns.

process.env.SESSION_SECRET = 'test-secret';

jest.mock('../config/db', () => ({
  sql: { UniqueIdentifier: 'uid', NVarChar: jest.fn(() => 'nvarchar'), Int: 'int' },
  getPool: jest.fn(),
  closePool: jest.fn().mockResolvedValue(),
}));
jest.mock('../config/queue', () => ({
  getRoundResolutionQueue: jest.fn(),
  closeQueue: jest.fn().mockResolvedValue(),
}));

const db = require('../config/db');
const { createToken } = require('../api/authTokens');
const { buildApp } = require('../server');

const hostId = '11111111-1111-4111-8111-111111111111';
const adminId = '33333333-3333-4333-8333-333333333333';
const disabledHostId = '44444444-4444-4444-8444-444444444444';
const matchA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const matchB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const staff = {
  [hostId]: { role: 'host', isActive: true },
  [adminId]: { role: 'admin', isActive: true },
  [disabledHostId]: { role: 'host', isActive: false },
};

// Fake SQL: the auth hook's staff lookup is answered from `staff`; every other query takes the
// next scripted result (an object, or an Error to throw).
global.fakeSql = {
  results: [],
  queries: [],
  makeRequest() {
    const inputs = {};
    const req = {
      input: jest.fn((name, type, value) => { inputs[name] = value; return req; }),
      query: jest.fn(async (text) => {
        if (text.includes('FROM staffAccount WHERE staffAccountId = @staffAccountId')) {
          const row = staff[inputs.staffAccountId];
          return { recordset: row ? [row] : [] };
        }
        global.fakeSql.queries.push({ text, inputs });
        const next = global.fakeSql.results.shift();
        if (next instanceof Error) throw next;
        return next;
      }),
    };
    return req;
  },
};

const staffToken = (id) => `Bearer ${createToken({ kind: 'staff', staffAccountId: id })}`;
const playerToken = () => `Bearer ${createToken({ kind: 'player', playerId: 'p1', matchId: matchA })}`;

// Script one leaderboard call: the COUNT query, then the page query.
function scriptLeaderboard(total, rows) {
  global.fakeSql.results.push({ recordset: [{ total }] }, { recordset: rows });
}

let app;

beforeAll(async () => {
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

const get = (auth, query = '') => app.inject({
  method: 'GET', url: '/api/leaderboard' + query, headers: auth ? { authorization: auth } : {},
});

describe('GET /api/leaderboard', () => {
  test('401 without a token', async () => {
    const res = await get(null);
    expect(res.statusCode).toBe(401);
    expect(global.fakeSql.queries).toHaveLength(0);
  });

  test('401 for a disabled host', async () => {
    const res = await get(staffToken(disabledHostId));
    expect(res.statusCode).toBe(401);
    expect(global.fakeSql.queries).toHaveLength(0);
  });

  test.each([
    ['a player', playerToken],
    ['a host', () => staffToken(hostId)],
    ['an admin', () => staffToken(adminId)],
  ])('200 for %s (any valid token may read it)', async (_label, token) => {
    scriptLeaderboard(0, []);
    const res = await get(token());
    expect(res.statusCode).toBe(200);
  });

  test('200 returns the Leaderboard envelope with ISO timestamps', async () => {
    const finishedA = new Date('2026-11-28T19:30:00Z');
    const finishedB = new Date('2026-11-21T18:10:00Z');
    scriptLeaderboard(3, [
      { nickname: 'Mira', score: 182, matchId: matchA, finishedAt: finishedA },
      { nickname: 'Mira', score: 141, matchId: matchB, finishedAt: finishedB },
      { nickname: 'Sam', score: 0, matchId: matchA, finishedAt: finishedA },
    ]);
    const res = await get(playerToken());

    expect(res.json()).toEqual({
      entries: [
        { nickname: 'Mira', score: 182, matchId: matchA, finishedAt: '2026-11-28T19:30:00.000Z' },
        { nickname: 'Mira', score: 141, matchId: matchB, finishedAt: '2026-11-21T18:10:00.000Z' },
        { nickname: 'Sam', score: 0, matchId: matchA, finishedAt: '2026-11-28T19:30:00.000Z' },
      ],
      total: 3,
      limit: 50,
      offset: 0,
    });
  });

  test('nicknames are not merged: the query reads one row per entry, with no GROUP BY', async () => {
    scriptLeaderboard(0, []);
    await get(playerToken());
    const page = global.fakeSql.queries[1];
    expect(page.text).toMatch(/FROM leaderboardEntry/);
    expect(page.text).not.toMatch(/GROUP BY/i);
  });

  test('sorts by score descending, then finishedAt ascending (AC-14)', async () => {
    scriptLeaderboard(0, []);
    await get(playerToken());
    expect(global.fakeSql.queries[1].text).toMatch(/ORDER BY score DESC, finishedAt ASC/);
  });

  test('defaults to limit 50, offset 0', async () => {
    scriptLeaderboard(0, []);
    await get(playerToken());
    expect(global.fakeSql.queries[1].inputs).toEqual({ limit: 50, offset: 0 });
  });

  test('passes limit and offset through as parameters, and echoes them', async () => {
    scriptLeaderboard(120, []);
    const res = await get(playerToken(), '?limit=10&offset=20');
    expect(global.fakeSql.queries[1].inputs).toEqual({ limit: 10, offset: 20 });
    expect(global.fakeSql.queries[1].text).toMatch(/OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY/);
    expect(res.json()).toMatchObject({ entries: [], total: 120, limit: 10, offset: 20 });
  });

  test.each([
    ['limit=0'],
    ['limit=101'],
    ['limit=abc'],
    ['offset=-1'],
    ['limit=2.5'],
  ])('400 for %s', async (query) => {
    const res = await get(playerToken(), '?' + query);
    expect(res.statusCode).toBe(400);
    expect(global.fakeSql.queries).toHaveLength(0);
  });

  test('500 on a database error', async () => {
    global.fakeSql.results.push(new Error('connection reset'));
    const res = await get(playerToken());
    expect(res.statusCode).toBe(500);
  });
});
