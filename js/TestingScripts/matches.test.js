'use strict';
// Route tests for js/api/matches.js. No live SQL Server or Redis: the db and queue
// modules are mocked, and each test scripts what the fake SQL returns.

process.env.SESSION_SECRET = 'test-secret';

jest.mock('../config/db', () => {
  class Transaction {
    constructor() {
      Transaction.instances.push(this);
      this.begin = jest.fn().mockResolvedValue();
      this.commit = jest.fn().mockResolvedValue();
      this.rollback = jest.fn().mockResolvedValue();
      this.request = jest.fn(() => global.fakeSql.makeRequest());
    }
  }
  Transaction.instances = [];
  return {
    sql: {
      UniqueIdentifier: 'uid', NVarChar: jest.fn(() => 'nvarchar'), Int: 'int', DateTime2: 'dt2', Transaction,
    },
    getPool: jest.fn(),
    closePool: jest.fn().mockResolvedValue(),
  };
});
jest.mock('../config/queue', () => ({
  getRoundResolutionQueue: jest.fn(),
  enqueueRoundResolution: jest.fn().mockResolvedValue(),
  closeQueue: jest.fn().mockResolvedValue(),
}));

const db = require('../config/db');
const queue = require('../config/queue');
const { createToken, readToken } = require('../api/authTokens');
const { buildApp } = require('../server');

const hostId = '11111111-1111-4111-8111-111111111111';
const otherHostId = '22222222-2222-4222-8222-222222222222';
const adminId = '33333333-3333-4333-8333-333333333333';
const matchId = '44444444-4444-4444-8444-444444444444';

const roles = { [hostId]: 'host', [otherHostId]: 'host', [adminId]: 'admin' };

// Fake SQL: the staff lookup is answered from `roles`; every other query takes the
// next scripted result (an object, or an Error to throw).
global.fakeSql = {
  results: [],
  queries: [],
  makeRequest() {
    const inputs = {};
    const req = {
      input: jest.fn((name, type, value) => { inputs[name] = value; return req; }),
      query: jest.fn(async (text) => {
        if (text.includes('FROM staffAccount')) {
          const role = roles[inputs.staffAccountId];
          return { recordset: role ? [{ role, isActive: true }] : [] };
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
const playerToken = () => `Bearer ${createToken({ kind: 'player', playerId: 'p1', matchId })}`;

function matchRow(overrides = {}) {
  return {
    matchId,
    joinCode: 'ABC234',
    status: 'lobby',
    hostId,
    durationSeconds: 180,
    startingCoins: 25,
    roundCoinIncome: 5,
    maxPlayers: 8,
    playerCount: 3,
    createdAt: new Date('2026-11-27T10:00:00Z'),
    startedAt: null,
    endsAt: null,
    ...overrides,
  };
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
  db.sql.Transaction.instances.length = 0;
  queue.enqueueRoundResolution.mockClear();
});

describe('POST /api/matches', () => {
  const create = (auth, payload) => app.inject({
    method: 'POST', url: '/api/matches', headers: auth ? { authorization: auth } : {}, payload,
  });

  test('401 without a token', async () => {
    const res = await create(null, {});
    expect(res.statusCode).toBe(401);
  });

  test('403 for a player token', async () => {
    const res = await create(playerToken(), {});
    expect(res.statusCode).toBe(403);
  });

  test('201 with defaults for a host', async () => {
    global.fakeSql.results.push({ recordset: [matchRow()] });
    const res = await create(staffToken(hostId), {});
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.status).toBe('lobby');
    expect(body.settings).toEqual({
      durationSeconds: 180, roundDurationMs: 15000, totalRounds: 12,
      startingCoins: 25, roundCoinIncome: 5, maxPlayers: 8,
    });
    const { inputs } = global.fakeSql.queries[0];
    expect(inputs.hostId).toBe(hostId);
    expect(inputs.joinCode).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    // 12 rounds × 15 s, stored as the match length.
    expect(inputs.durationSeconds).toBe(180);
  });

  test('passes custom settings through', async () => {
    global.fakeSql.results.push({ recordset: [matchRow({ durationSeconds: 60, maxPlayers: 4 })] });
    const res = await create(staffToken(adminId), { totalRounds: 4, maxPlayers: 4 });
    expect(res.statusCode).toBe(201);
    expect(global.fakeSql.queries[0].inputs).toMatchObject({ durationSeconds: 60, maxPlayers: 4, startingCoins: 25 });
    expect(res.json().settings).toMatchObject({ totalRounds: 4, durationSeconds: 60 });
  });

  test('400 for an unknown field', async () => {
    const res = await create(staffToken(hostId), { bogus: 1 });
    expect(res.statusCode).toBe(400);
  });

  test.each([
    ['0 rounds', { totalRounds: 0 }],
    ['121 rounds', { totalRounds: 121 }],
    ['a fractional round count', { totalRounds: 2.5 }],
    ['a duration instead of a round count', { durationSeconds: 180 }],
  ])('400 for %s (AC-13b)', async (_label, payload) => {
    const res = await create(staffToken(hostId), payload);
    expect(res.statusCode).toBe(400);
    expect(global.fakeSql.queries).toHaveLength(0);
  });

  test.each([1, 120])('201 for %i rounds, stored as rounds × 15 s', async (totalRounds) => {
    global.fakeSql.results.push({ recordset: [matchRow({ durationSeconds: totalRounds * 15 })] });
    const res = await create(staffToken(hostId), { totalRounds });
    expect(res.statusCode).toBe(201);
    expect(global.fakeSql.queries[0].inputs.durationSeconds).toBe(totalRounds * 15);
    expect(res.json().settings.totalRounds).toBe(totalRounds);
  });

  test('400 for out-of-range maxPlayers', async () => {
    const res = await create(staffToken(hostId), { maxPlayers: 9 });
    expect(res.statusCode).toBe(400);
  });

  test('retries when the join code collides', async () => {
    const dup = Object.assign(new Error('duplicate key'), { number: 2627 });
    global.fakeSql.results.push(dup, { recordset: [matchRow()] });
    const res = await create(staffToken(hostId), {});
    expect(res.statusCode).toBe(201);
    expect(global.fakeSql.queries).toHaveLength(2);
  });
});

describe('POST /api/matches/join', () => {
  const join = (payload) => app.inject({ method: 'POST', url: '/api/matches/join', payload });
  const playerId = '55555555-5555-4555-8555-555555555555';

  test('400 when nickname is missing', async () => {
    const res = await join({ joinCode: 'ABC234' });
    expect(res.statusCode).toBe(400);
  });

  test('400 for an unknown field', async () => {
    const res = await join({ joinCode: 'ABC234', nickname: 'Bob', bogus: 1 });
    expect(res.statusCode).toBe(400);
  });

  test('400 for a whitespace-only nickname', async () => {
    const res = await join({ joinCode: 'ABC234', nickname: '   ' });
    expect(res.statusCode).toBe(400);
    expect(global.fakeSql.queries).toHaveLength(0);
  });

  test('404 JOIN_CODE_NOT_FOUND for an unknown code', async () => {
    global.fakeSql.results.push({ recordset: [] });
    const res = await join({ joinCode: 'ZZZZZZ', nickname: 'Bob' });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('JOIN_CODE_NOT_FOUND');
    expect(db.sql.Transaction.instances[0].rollback).toHaveBeenCalled();
  });

  test('409 MATCH_NOT_IN_LOBBY once the match is running', async () => {
    global.fakeSql.results.push({ recordset: [matchRow({ status: 'running' })] });
    const res = await join({ joinCode: 'ABC234', nickname: 'Bob' });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('MATCH_NOT_IN_LOBBY');
  });

  test('409 MATCH_FULL when playerCount reaches maxPlayers', async () => {
    global.fakeSql.results.push({ recordset: [matchRow({ playerCount: 8 })] });
    const res = await join({ joinCode: 'ABC234', nickname: 'Bob' });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('MATCH_FULL');
  });

  test('409 NICKNAME_TAKEN when the nickname is already in the match', async () => {
    global.fakeSql.results.push({ recordset: [matchRow()] }, { recordset: [{ taken: 1 }] });
    const res = await join({ joinCode: 'ABC234', nickname: 'bob' });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('NICKNAME_TAKEN');
    expect(db.sql.Transaction.instances[0].commit).not.toHaveBeenCalled();
  });

  test('409 NICKNAME_TAKEN when a concurrent join wins the unique constraint', async () => {
    const dup = Object.assign(new Error('duplicate key'), { number: 2627 });
    global.fakeSql.results.push({ recordset: [matchRow()] }, { recordset: [] }, dup);
    const res = await join({ joinCode: 'ABC234', nickname: 'Bob' });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('NICKNAME_TAKEN');
    expect(db.sql.Transaction.instances[0].rollback).toHaveBeenCalled();
  });

  test('201 joins and returns a match-scoped player token', async () => {
    global.fakeSql.results.push(
      { recordset: [matchRow()] },
      { recordset: [] },
      { recordset: [{ matchPlayerId: playerId, nickname: 'Bob' }] },
    );
    const res = await join({ joinCode: 'abc234', nickname: '  Bob ' });
    expect(res.statusCode).toBe(201);

    const body = res.json();
    expect(body).toMatchObject({ matchId, playerId, nickname: 'Bob' });
    expect(readToken(body.token)).toMatchObject({ kind: 'player', playerId, matchId });

    expect(global.fakeSql.queries[0].inputs.joinCode).toBe('ABC234');
    expect(global.fakeSql.queries[2].text).toMatch(/INSERT INTO matchPlayer/);
    expect(global.fakeSql.queries[2].text).toMatch(/playerCount = playerCount \+ 1/);
    expect(global.fakeSql.queries[2].inputs).toMatchObject({ nickname: 'Bob', coins: 25 });
    expect(db.sql.Transaction.instances[0].commit).toHaveBeenCalled();
  });
});

describe('POST /api/matches/:matchId/start', () => {
  const start = (auth, id = matchId) => app.inject({
    method: 'POST', url: `/api/matches/${id}/start`, headers: auth ? { authorization: auth } : {},
  });

  test('400 for a non-uuid id', async () => {
    const res = await start(staffToken(hostId), 'not-a-uuid');
    expect(res.statusCode).toBe(400);
  });

  test('401 without a token, before any transaction starts', async () => {
    const res = await start(null);
    expect(res.statusCode).toBe(401);
    expect(db.sql.Transaction.instances).toHaveLength(0);
    expect(queue.enqueueRoundResolution).not.toHaveBeenCalled();
  });

  test('403 for a player of the match, before any transaction starts', async () => {
    const res = await start(playerToken());
    expect(res.statusCode).toBe(403);
    expect(db.sql.Transaction.instances).toHaveLength(0);
    expect(queue.enqueueRoundResolution).not.toHaveBeenCalled();
  });

  test('404 when the match does not exist', async () => {
    global.fakeSql.results.push({ recordset: [] });
    const res = await start(staffToken(hostId));
    expect(res.statusCode).toBe(404);
    expect(db.sql.Transaction.instances[0].rollback).toHaveBeenCalled();
  });

  test('403 for a host who does not own the match', async () => {
    global.fakeSql.results.push({ recordset: [matchRow()] });
    const res = await start(staffToken(otherHostId));
    expect(res.statusCode).toBe(403);
  });

  test('409 MATCH_NOT_IN_LOBBY when already running', async () => {
    global.fakeSql.results.push({ recordset: [matchRow({ status: 'running' })] });
    const res = await start(staffToken(hostId));
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('MATCH_NOT_IN_LOBBY');
  });

  test('409 NOT_ENOUGH_PLAYERS with one player', async () => {
    global.fakeSql.results.push({ recordset: [matchRow({ playerCount: 1 })] });
    const res = await start(staffToken(hostId));
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('NOT_ENOUGH_PLAYERS');
  });

  test('200 starts the match and schedules round 1', async () => {
    const startedAt = new Date();
    const endsAt = new Date(startedAt.getTime() + 180000);
    global.fakeSql.results.push(
      { recordset: [matchRow()] },
      { recordset: [matchRow({ status: 'running', startedAt, endsAt })] },
    );
    const res = await start(staffToken(hostId));
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('running');

    const tx = db.sql.Transaction.instances[0];
    expect(tx.commit).toHaveBeenCalled();
    expect(tx.rollback).not.toHaveBeenCalled();
    expect(global.fakeSql.queries[1].text).toMatch(/INSERT INTO matchRound/);
    expect(global.fakeSql.queries[1].text).toMatch(/INSERT INTO item/);

    expect(queue.enqueueRoundResolution).toHaveBeenCalledTimes(1);
    const job = queue.enqueueRoundResolution.mock.calls[0][0];
    expect(job.matchId).toBe(matchId);
    expect(job.roundNumber).toBe(1);
    expect(job.delayMs).toBeGreaterThan(0);
    expect(job.delayMs).toBeLessThanOrEqual(15000);
    expect(job.delayMs).toBeGreaterThan(7000);
  });

  test('admin may start a match they do not own', async () => {
    global.fakeSql.results.push(
      { recordset: [matchRow()] },
      { recordset: [matchRow({ status: 'running' })] },
    );
    const res = await start(staffToken(adminId));
    expect(res.statusCode).toBe(200);
  });
});

describe('GET /api/matches/:matchId/state', () => {
  const p1 = '55555555-5555-4555-8555-555555555555';
  const p2 = '66666666-6666-4666-8666-666666666666';
  const item1 = '77777777-7777-4777-8777-777777777777';
  const item2 = '88888888-8888-4888-8888-888888888888';
  const roundEndsAt = new Date('2026-11-27T10:00:07Z');
  const matchEndsAt = new Date('2026-11-27T10:03:00Z');

  const meToken = (mid = matchId) => `Bearer ${createToken({ kind: 'player', playerId: p1, matchId: mid })}`;
  const getState = (auth, id = matchId) => app.inject({
    method: 'GET', url: `/api/matches/${id}/state`, headers: auth ? { authorization: auth } : {},
  });

  const players = [
    { matchPlayerId: p1, nickname: 'Alice', coins: 12, score: 4 },
    { matchPlayerId: p2, nickname: 'Bob', coins: 30, score: 0 },
  ];
  const items = [
    {
      itemId: item1, pointValue: 6, spawnRound: 1, lifetimeRounds: 3, roundsLeft: 2, status: 'open',
      currentBid: 9, closedRound: null, currentBidHolderId: p2, currentBidHolderNickname: 'Bob',
      winnerPlayerId: null, winnerNickname: null,
    },
    {
      itemId: item2, pointValue: 4, spawnRound: 1, lifetimeRounds: 1, roundsLeft: 0, status: 'closed',
      currentBid: 5, closedRound: 1, currentBidHolderId: p1, currentBidHolderNickname: 'Alice',
      winnerPlayerId: p1, winnerNickname: 'Alice',
    },
  ];

  // match, latest round, players, items (+ the caller's bids for player tokens)
  function scriptRunning(extra = []) {
    global.fakeSql.results.push(
      { recordset: [matchRow({ status: 'running', startedAt: new Date('2026-11-27T10:00:00Z'), endsAt: matchEndsAt })] },
      { recordset: [{ roundNumber: 2, endsAt: roundEndsAt }] },
      { recordset: players },
      { recordset: items },
      ...extra,
    );
  }

  test('401 without a token', async () => {
    const res = await getState();
    expect(res.statusCode).toBe(401);
  });

  test('404 for a player of another match, without touching the db', async () => {
    const res = await getState(meToken('99999999-9999-4999-8999-999999999999'));
    expect(res.statusCode).toBe(404);
    expect(global.fakeSql.queries).toHaveLength(0);
  });

  test('404 when the match does not exist', async () => {
    global.fakeSql.results.push({ recordset: [] });
    const res = await getState(staffToken(adminId));
    expect(res.statusCode).toBe(404);
  });

  test('403 for a host who does not own the match', async () => {
    global.fakeSql.results.push({ recordset: [matchRow()] });
    const res = await getState(staffToken(otherHostId));
    expect(res.statusCode).toBe(403);
  });

  test('lobby: round 0 and no countdowns', async () => {
    global.fakeSql.results.push(
      { recordset: [matchRow()] },
      { recordset: [] },
      { recordset: players },
      { recordset: [] },
    );
    const res = await getState(staffToken(hostId));
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('lobby');
    expect(body.currentRound).toBe(0);
    expect(body.roundEndsAt).toBeNull();
    expect(body.matchEndsAt).toBeNull();
    expect(body.openItems).toEqual([]);
    expect(body.closedItems).toEqual([]);
    expect(body.settings.totalRounds).toBe(12);
    expect(Number.isNaN(Date.parse(body.serverTime))).toBe(false);
  });

  test('player sees own coins and totals, but no one else\'s coins and no join code', async () => {
    scriptRunning([{ recordset: [{ itemId: item1, myTotal: 7, bidThisRound: 1 }, { itemId: item2, myTotal: 5, bidThisRound: 0 }] }]);
    const res = await getState(meToken());
    expect(res.statusCode).toBe(200);
    const body = res.json();

    expect(body.currentRound).toBe(2);
    expect(body.roundEndsAt).toBe(roundEndsAt.toISOString());
    expect(body.matchEndsAt).toBe(matchEndsAt.toISOString());
    expect(body.me).toEqual({ playerId: p1, nickname: 'Alice', coins: 12, score: 4 });
    expect(body.players).toEqual([
      { playerId: p1, nickname: 'Alice', score: 4 },
      { playerId: p2, nickname: 'Bob', score: 0 },
    ]);
    expect(body).not.toHaveProperty('joinCode');

    expect(body.openItems).toEqual([{
      itemId: item1, pointValue: 6, spawnRound: 1, lifetimeRounds: 3, roundsLeft: 2,
      currentBid: 9, currentBidHolder: { playerId: p2, nickname: 'Bob' }, myTotal: 7, myBidThisRound: true,
    }]);
    expect(body.closedItems).toEqual([{
      itemId: item2, pointValue: 4, spawnRound: 1, lifetimeRounds: 1, closedRound: 1,
      winningBid: 5, winner: { playerId: p1, nickname: 'Alice' }, myTotal: 5,
    }]);

    const bidQuery = global.fakeSql.queries[4];
    expect(bidQuery.inputs.playerId).toBe(p1);
    expect(bidQuery.inputs.currentRound).toBe(2);
  });

  test('player with no bids gets myTotal 0 and myBidThisRound false', async () => {
    scriptRunning([{ recordset: [] }]);
    const res = await getState(meToken());
    const [open] = res.json().openItems;
    expect(open.myTotal).toBe(0);
    expect(open.myBidThisRound).toBe(false);
  });

  test('admin sees the join code, me is null, and no per-player bid fields', async () => {
    scriptRunning();
    const res = await getState(staffToken(adminId));
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.joinCode).toBe('ABC234');
    expect(body.me).toBeNull();
    expect(body.openItems[0]).not.toHaveProperty('myTotal');
    expect(body.openItems[0]).not.toHaveProperty('myBidThisRound');
    expect(body.closedItems[0]).not.toHaveProperty('myTotal');
    expect(body.players.every((p) => !('coins' in p))).toBe(true);
    expect(global.fakeSql.queries).toHaveLength(4);
  });

  test('owning host may read the state', async () => {
    scriptRunning();
    const res = await getState(staffToken(hostId));
    expect(res.statusCode).toBe(200);
    expect(res.json().joinCode).toBe('ABC234');
  });
});

describe('POST /api/matches/:matchId/items/:itemId/bids', () => {
  const p1 = '55555555-5555-4555-8555-555555555555';
  const itemId = '66666666-6666-4666-8666-666666666666';
  const bidId = '77777777-7777-4777-8777-777777777777';
  const receivedAt = new Date('2026-11-27T10:00:12.345Z');
  const url = `/api/matches/${matchId}/items/${itemId}/bids`;
  const meToken = (forMatch = matchId) => `Bearer ${createToken({ kind: 'player', playerId: p1, matchId: forMatch })}`;
  const bid = (auth, payload = { amount: 4 }) => app.inject({
    method: 'POST', url, headers: auth ? { authorization: auth } : {}, payload,
  });

  const running = () => ({ recordset: [{ status: 'running', endsAt: new Date(Date.now() + 60000) }] });
  const openItem = (currentBid = 5) => ({ recordset: [{ status: 'open', currentBid }] });
  const round = { recordset: [{ roundNumber: 3 }] };

  // match, item, round, player, my prior bids on the item, then the insert and coin update
  function script({ coins = 10, priorTotal = 0, bidThisRound = 0, currentBid = 5 } = {}, extra = []) {
    global.fakeSql.results.push(
      running(),
      openItem(currentBid),
      round,
      { recordset: [{ coins }] },
      { recordset: [{ total: priorTotal, bidThisRound }] },
      ...extra,
    );
  }
  const tx = () => db.sql.Transaction.instances[0];
  const inserted = () => global.fakeSql.queries.some((q) => q.text.includes('INSERT INTO bid'));

  test('401 without a token', async () => {
    expect((await bid()).statusCode).toBe(401);
  });

  test('403 for staff', async () => {
    expect((await bid(staffToken(adminId))).statusCode).toBe(403);
  });

  test('404 for a player of another match, without touching the db', async () => {
    const res = await bid(meToken('99999999-9999-4999-8999-999999999999'));
    expect(res.statusCode).toBe(404);
    expect(global.fakeSql.queries).toHaveLength(0);
  });

  test.each([
    ['zero', { amount: 0 }],
    ['a fraction', { amount: 1.5 }],
    ['a string', { amount: 'lots' }],
    ['missing', {}],
    ['an extra field', { amount: 3, matchPlayerId: p1 }],
  ])('400 when amount is %s', async (_label, payload) => {
    const res = await bid(meToken(), payload);
    expect(res.statusCode).toBe(400);
    expect(global.fakeSql.queries).toHaveLength(0);
  });

  test('404 when the item is not in this match', async () => {
    global.fakeSql.results.push(running(), { recordset: [] });
    const res = await bid(meToken());
    expect(res.statusCode).toBe(404);
    expect(tx().rollback).toHaveBeenCalled();
  });

  test.each([
    ['finished', { status: 'finished', endsAt: new Date(Date.now() - 1000) }],
    ['past its end time', { status: 'running', endsAt: new Date(Date.now() - 1000) }],
    ['still in the lobby', { status: 'lobby', endsAt: null }],
  ])('409 MATCH_NOT_RUNNING when the match is %s', async (_label, row) => {
    global.fakeSql.results.push({ recordset: [row] }, openItem(), round);
    const res = await bid(meToken());
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('MATCH_NOT_RUNNING');
    expect(inserted()).toBe(false);
  });

  test('409 ITEM_CLOSED for a closed item', async () => {
    global.fakeSql.results.push(running(), { recordset: [{ status: 'closed', currentBid: 5 }] }, round);
    const res = await bid(meToken());
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('ITEM_CLOSED');
    expect(inserted()).toBe(false);
  });

  test('409 ALREADY_BID_THIS_ROUND for a second bid in the same round', async () => {
    script({ priorTotal: 6, bidThisRound: 1 });
    const res = await bid(meToken());
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('ALREADY_BID_THIS_ROUND');
    expect(inserted()).toBe(false);
    expect(tx().rollback).toHaveBeenCalled();
  });

  test('409 ALREADY_BID_THIS_ROUND when a racing bid hits the unique key', async () => {
    script({ currentBid: 0 }, [Object.assign(new Error('duplicate'), { number: 2627 })]);
    const res = await bid(meToken());
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('ALREADY_BID_THIS_ROUND');
    expect(tx().commit).not.toHaveBeenCalled();
    expect(tx().rollback).toHaveBeenCalled();
  });

  test('422 INSUFFICIENT_COINS when the bid is above my coins', async () => {
    script({ coins: 3 });
    const res = await bid(meToken(), { amount: 4 });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('INSUFFICIENT_COINS');
    expect(inserted()).toBe(false);
    expect(tx().rollback).toHaveBeenCalled();
  });

  test('422 TOTAL_NOT_ABOVE_CURRENT_BID when my total only ties the current bid', async () => {
    script({ priorTotal: 1, currentBid: 5 });
    const res = await bid(meToken(), { amount: 4 });
    expect(res.statusCode).toBe(422);
    expect(res.json().code).toBe('TOTAL_NOT_ABOVE_CURRENT_BID');
    expect(inserted()).toBe(false);
  });

  test('201: cumulative total beats the current bid and coins drop by the bid only', async () => {
    script({ coins: 10, priorTotal: 3, currentBid: 6 }, [
      { recordset: [{ bidId, receivedAt }] },
      { recordset: [{ coins: 6 }] },
    ]);
    const res = await bid(meToken(), { amount: 4 });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({
      bidId, itemId, amount: 4, roundNumber: 3, receivedAt: receivedAt.toISOString(), myTotal: 7, coins: 6,
    });
    expect(tx().commit).toHaveBeenCalled();

    const insert = global.fakeSql.queries.find((q) => q.text.includes('INSERT INTO bid'));
    expect(insert.inputs).toMatchObject({ itemId, playerId: p1, amount: 4, roundNumber: 3 });
    const update = global.fakeSql.queries.find((q) => q.text.includes('UPDATE matchPlayer'));
    expect(update.inputs.amount).toBe(4);
  });

  test('201: first bid on an item may spend every coin', async () => {
    script({ coins: 6, priorTotal: 0, currentBid: 0 }, [
      { recordset: [{ bidId, receivedAt }] },
      { recordset: [{ coins: 0 }] },
    ]);
    const res = await bid(meToken(), { amount: 6 });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ myTotal: 6, coins: 0 });
  });
});

describe('POST /api/matches/:matchId/end', () => {
  const end = (auth, id = matchId) => app.inject({
    method: 'POST', url: `/api/matches/${id}/end`, headers: auth ? { authorization: auth } : {},
  });
  const running = (overrides = {}) => matchRow({ status: 'running', ...overrides });
  const itemId = '55555555-5555-4555-8555-555555555555';
  const winnerId = '66666666-6666-4666-8666-666666666666';

  // Lock, claim rounds, open items, bids, item update, score update, finish, reload.
  function scriptEnd(first = running()) {
    global.fakeSql.results.push(
      { recordset: [first] },
      { recordset: [{ roundNumber: 4 }] },
      { recordset: [{ itemId, pointValue: 40, roundsLeft: 3, currentBid: 2, currentBidHolderId: winnerId }] },
      { recordset: [{ itemId, matchPlayerId: winnerId, amount: 2, receivedAt: new Date() }] },
      { rowsAffected: [1] },
      { rowsAffected: [1] },
      { rowsAffected: [1] },
      { recordset: [running({ status: 'finished', hostId: first.hostId })] },
    );
  }

  test('401 without a token', async () => {
    const res = await end(null);
    expect(res.statusCode).toBe(401);
  });

  test('403 for a player', async () => {
    const res = await end(playerToken());
    expect(res.statusCode).toBe(403);
  });

  test('404 when the match does not exist', async () => {
    global.fakeSql.results.push({ recordset: [] });
    const res = await end(staffToken(hostId));
    expect(res.statusCode).toBe(404);
    expect(db.sql.Transaction.instances[0].rollback).toHaveBeenCalled();
  });

  test('403 for a host who does not own the match', async () => {
    global.fakeSql.results.push({ recordset: [running()] });
    const res = await end(staffToken(otherHostId));
    expect(res.statusCode).toBe(403);
  });

  test('409 MATCH_NOT_RUNNING for a lobby match', async () => {
    global.fakeSql.results.push({ recordset: [matchRow()] });
    const res = await end(staffToken(hostId));
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('MATCH_NOT_RUNNING');
  });

  test('409 MATCH_NOT_RUNNING for a finished match', async () => {
    global.fakeSql.results.push({ recordset: [running({ status: 'finished' })] });
    const res = await end(staffToken(hostId));
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('MATCH_NOT_RUNNING');
  });

  test('200 closes open items, awards points and writes the leaderboard', async () => {
    scriptEnd();
    const res = await end(staffToken(hostId));
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('finished');

    const tx = db.sql.Transaction.instances[0];
    expect(tx.commit).toHaveBeenCalled();
    expect(tx.rollback).not.toHaveBeenCalled();

    const q = global.fakeSql.queries;
    expect(q[1].text).toMatch(/UPDATE matchRound SET resolvedAt/);
    expect(q[3].inputs.roundNumber).toBe(4);
    expect(q[4].inputs).toMatchObject({ status: 'closed', roundsLeft: 0, winnerId, closedRound: 4 });
    expect(q[5].inputs).toMatchObject({ matchPlayerId: winnerId, points: 40 });
    expect(q[6].text).toMatch(/status = 'finished'/);
    expect(q[6].text).toMatch(/INSERT INTO leaderboardEntry/);
    expect(queue.enqueueRoundResolution).not.toHaveBeenCalled();
  });

  test('admin may end a match they do not own', async () => {
    scriptEnd(running({ hostId: otherHostId }));
    const res = await end(staffToken(adminId));
    expect(res.statusCode).toBe(200);
  });
});

describe('GET /api/matches/:matchId/results', () => {
  const results = (auth, id = matchId) => app.inject({
    method: 'GET', url: `/api/matches/${id}/results`, headers: auth ? { authorization: auth } : {},
  });
  const finishedAt = new Date('2026-11-27T10:03:00Z');
  const finished = (overrides = {}) => matchRow({ status: 'finished', finishedAt, ...overrides });
  const ann = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
  const ben = 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB';
  const cat = 'CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC';

  // Match, total rounds, players, won items, coins spent.
  function scriptResults(first = finished()) {
    global.fakeSql.results.push(
      { recordset: [first] },
      { recordset: [{ totalRounds: 3 }] },
      { recordset: [
        { matchPlayerId: cat, nickname: 'Cat', score: 20 },
        { matchPlayerId: ann, nickname: 'Ann', score: 50 },
        { matchPlayerId: ben, nickname: 'Ben', score: 50 },
      ] },
      { recordset: [
        { winnerPlayerId: ann, pointValue: 30, closedRound: 1 },
        { winnerPlayerId: ann, pointValue: 20, closedRound: 3 },
        { winnerPlayerId: ben.toLowerCase(), pointValue: 50, closedRound: 2 },
        { winnerPlayerId: cat, pointValue: 20, closedRound: 3 },
      ] },
      { recordset: [
        { matchPlayerId: ann.toLowerCase(), coinsSpent: 12 },
        { matchPlayerId: ben, coinsSpent: 9 },
      ] },
    );
  }

  test('401 without a token', async () => {
    const res = await results(null);
    expect(res.statusCode).toBe(401);
  });

  test('404 for a player of another match, without touching the database', async () => {
    const res = await results(playerToken(), '99999999-9999-4999-8999-999999999999');
    expect(res.statusCode).toBe(404);
    expect(global.fakeSql.queries).toHaveLength(0);
  });

  test('404 when the match does not exist', async () => {
    global.fakeSql.results.push({ recordset: [] });
    const res = await results(staffToken(adminId));
    expect(res.statusCode).toBe(404);
  });

  test('403 for a host who does not own the match', async () => {
    global.fakeSql.results.push({ recordset: [finished()] });
    const res = await results(staffToken(otherHostId));
    expect(res.statusCode).toBe(403);
  });

  test('409 MATCH_NOT_FINISHED for a running match', async () => {
    global.fakeSql.results.push({ recordset: [matchRow({ status: 'running' })] });
    const res = await results(staffToken(hostId));
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('MATCH_NOT_FINISHED');
  });

  test('200 with tied rankings, winners, gaps and per-round scores', async () => {
    scriptResults();
    const res = await results(staffToken(adminId));
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.matchId).toBe(matchId);
    expect(body.finishedAt).toBe(finishedAt.toISOString());
    expect(body.totalRounds).toBe(3);
    expect(body.rankings).toEqual([
      { rank: 1, playerId: ann, nickname: 'Ann', finalScore: 50, isWinner: true, gapToWinner: 0,
        itemsWon: 2, coinsSpent: 12, scoreByRound: [0, 30, 30, 50] },
      { rank: 1, playerId: ben, nickname: 'Ben', finalScore: 50, isWinner: true, gapToWinner: 0,
        itemsWon: 1, coinsSpent: 9, scoreByRound: [0, 0, 50, 50] },
      { rank: 3, playerId: cat, nickname: 'Cat', finalScore: 20, isWinner: false, gapToWinner: 30,
        itemsWon: 1, coinsSpent: 0, scoreByRound: [0, 0, 0, 20] },
    ]);
  });

  test('200 for a player of the match and for the owning host', async () => {
    scriptResults();
    expect((await results(playerToken(), matchId.toUpperCase())).statusCode).toBe(200);
    scriptResults(finished({ hostId: hostId.toUpperCase() }));
    expect((await results(staffToken(hostId))).statusCode).toBe(200);
  });
});
