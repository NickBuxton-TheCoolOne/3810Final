'use strict';
// End-to-end test against a running server and worker backed by real SQL Server and Redis.
// Plays one match through the API: admin creates a host, the host runs a match, two
// players bid, the worker resolves a round, the host ends the match, and the results and
// leaderboard reflect it. Every response is also checked against openapi.yaml, so this
// catches what the real database driver returns, which the mocked tests cannot.
//
// Skipped unless E2E_BASE_URL is set. CI sets it in the `e2e` job; to run it locally,
// start the server and worker against a migrated database with a seeded admin, then:
//   $env:E2E_BASE_URL='http://localhost:3000'; $env:E2E_ADMIN_USERNAME='...'; $env:E2E_ADMIN_PASSWORD='...'
//   npm run test:e2e

const path = require('path');
const request = require('supertest');
const jestOpenAPI = require('jest-openapi').default;

const baseUrl = process.env.E2E_BASE_URL;
const describeE2e = baseUrl ? describe : describe.skip;

jestOpenAPI(path.join(__dirname, '..', '..', 'openapi.yaml'));
jest.setTimeout(60000);

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const bearer = (token) => `Bearer ${token}`;

// Send a request, then check the status and the response against openapi.yaml.
async function call(status, method, url, { token, body } = {}) {
  let req = request(baseUrl)[method](url);
  if (token) req = req.set('Authorization', bearer(token));
  if (body !== undefined) req = req.send(body);
  const res = await req;
  if (res.status !== status) {
    throw new Error(`${method.toUpperCase()} ${url}: expected ${status}, got ${res.status} ${JSON.stringify(res.body)}`);
  }
  expect(res).toSatisfyApiSpec();
  return res.body;
}

describeE2e('end-to-end match against real SQL Server and Redis', () => {
  const run = Date.now().toString(36);
  const hostUsername = `e2eHost${run}`;
  const hostPassword = 'e2e host password';
  const s = {};

  test('health check', async () => {
    expect(await call(200, 'get', '/healthz')).toEqual({ status: 'ok' });
  });

  test('the seeded admin logs in and creates a host, who can log in', async () => {
    const admin = await call(200, 'post', '/api/auth/login', {
      body: { username: process.env.E2E_ADMIN_USERNAME, password: process.env.E2E_ADMIN_PASSWORD },
    });
    expect(admin.staff.role).toBe('admin');
    s.adminToken = admin.token;

    const host = await call(201, 'post', '/api/admin/hosts', {
      token: s.adminToken, body: { username: hostUsername, password: hostPassword },
    });
    expect(host).toMatchObject({ username: hostUsername, role: 'host', isActive: true });
    s.hostId = host.staffId;

    await call(409, 'post', '/api/admin/hosts', {
      token: s.adminToken, body: { username: hostUsername, password: hostPassword },
    });

    const hosts = await call(200, 'get', '/api/admin/hosts', { token: s.adminToken });
    expect(hosts.map((h) => h.username)).toContain(hostUsername);

    s.hostToken = (await call(200, 'post', '/api/auth/login', {
      body: { username: hostUsername, password: hostPassword },
    })).token;
  });

  test('the host creates a match and two players join it', async () => {
    const match = await call(201, 'post', '/api/matches', {
      token: s.hostToken, body: { totalRounds: 4, startingCoins: 25, roundCoinIncome: 5, maxPlayers: 2 },
    });
    expect(match).toMatchObject({ status: 'lobby', playerCount: 0 });
    // AC-13b: the host picks rounds; the match lasts rounds × 15 s.
    expect(match.settings).toMatchObject({ totalRounds: 4, roundDurationMs: 15000, durationSeconds: 60 });
    expect(match.hostId.toLowerCase()).toBe(s.hostId.toLowerCase());
    s.matchId = match.matchId;

    const join = (nickname) => call(201, 'post', '/api/matches/join', {
      body: { joinCode: match.joinCode.toLowerCase(), nickname },
    });
    s.alice = await join(`Alice${run}`);
    await call(409, 'post', '/api/matches/join', { body: { joinCode: match.joinCode, nickname: `alice${run}` } });
    s.bob = await join(`Bob${run}`);
    await call(409, 'post', '/api/matches/join', { body: { joinCode: match.joinCode, nickname: 'Carol' } });

    const state = await call(200, 'get', `/api/matches/${s.matchId}/state`, { token: s.hostToken });
    expect(state).toMatchObject({ status: 'lobby', currentRound: 0, joinCode: match.joinCode });
    expect(state.players).toHaveLength(2);
  });

  test('a player cannot start the match', async () => {
    await call(403, 'post', `/api/matches/${s.matchId}/start`, { token: s.alice.token });
  });

  test('the host starts the match and both players bid in round 1', async () => {
    const started = await call(200, 'post', `/api/matches/${s.matchId}/start`, { token: s.hostToken });
    expect(started.status).toBe('running');

    const state = await call(200, 'get', `/api/matches/${s.matchId}/state`, { token: s.alice.token });
    expect(state).toMatchObject({ status: 'running', currentRound: 1 });
    expect(state.me).toMatchObject({ coins: 25, score: 0 });
    expect(state.joinCode).toBeUndefined();
    expect(state.openItems).toHaveLength(1);
    s.item = state.openItems[0];

    const bidUrl = `/api/matches/${s.matchId}/items/${s.item.itemId}/bids`;
    const aliceBid = await call(201, 'post', bidUrl, { token: s.alice.token, body: { amount: 5 } });
    expect(aliceBid).toMatchObject({ amount: 5, roundNumber: 1, myTotal: 5, coins: 20 });
    await call(409, 'post', bidUrl, { token: s.alice.token, body: { amount: 1 } });
    await call(422, 'post', bidUrl, { token: s.bob.token, body: { amount: 26 } });
    const bobBid = await call(201, 'post', bidUrl, { token: s.bob.token, body: { amount: 3 } });
    expect(bobBid.coins).toBe(22);

    const seen = await call(200, 'get', `/api/matches/${s.matchId}/state`, { token: s.bob.token });
    expect(seen.openItems[0]).toMatchObject({ myTotal: 3, myBidThisRound: true });
  });

  test('the worker resolves round 1: Alice leads or wins, everyone is paid income', async () => {
    let state;
    for (let i = 0; i < 60; i += 1) {
      state = await call(200, 'get', `/api/matches/${s.matchId}/state`, { token: s.alice.token });
      if (state.currentRound >= 2) break;
      await sleep(500);
    }
    expect(state.currentRound).toBe(2);
    expect(state.me.coins).toBe(25 - 5 + 5);

    const open = state.openItems.find((it) => it.itemId === s.item.itemId);
    const closed = state.closedItems.find((it) => it.itemId === s.item.itemId);
    if (open) {
      expect(open).toMatchObject({ currentBid: 5, myTotal: 5, myBidThisRound: false });
      expect(open.currentBidHolder.playerId.toLowerCase()).toBe(s.alice.playerId.toLowerCase());
    } else {
      expect(closed).toMatchObject({ winningBid: 5, closedRound: 1 });
      expect(closed.winner.playerId.toLowerCase()).toBe(s.alice.playerId.toLowerCase());
    }
  });

  test('the host ends the match; results and leaderboard show Alice winning', async () => {
    const ended = await call(200, 'post', `/api/matches/${s.matchId}/end`, { token: s.hostToken });
    expect(ended.status).toBe('finished');
    await call(409, 'post', `/api/matches/${s.matchId}/end`, { token: s.hostToken });

    const results = await call(200, 'get', `/api/matches/${s.matchId}/results`, { token: s.bob.token });
    expect(results.rankings).toHaveLength(2);
    const [first, second] = results.rankings;
    expect(first.playerId.toLowerCase()).toBe(s.alice.playerId.toLowerCase());
    expect(first).toMatchObject({ rank: 1, isWinner: true, finalScore: s.item.pointValue, itemsWon: 1, coinsSpent: 5 });
    expect(second).toMatchObject({ rank: 2, isWinner: false, finalScore: 0, coinsSpent: 3 });
    expect(first.scoreByRound[0]).toBe(0);
    expect(first.scoreByRound[first.scoreByRound.length - 1]).toBe(s.item.pointValue);

    const board = await call(200, 'get', '/api/leaderboard?limit=100', { token: s.alice.token });
    const mine = board.entries.filter((e) => e.matchId.toLowerCase() === s.matchId.toLowerCase());
    expect(mine.map((e) => e.nickname).sort()).toEqual([s.alice.nickname, s.bob.nickname].sort());
  });

  test('a disabled host is locked out at once (AC-21)', async () => {
    const disabled = await call(200, 'post', `/api/admin/hosts/${s.hostId}/disable`, { token: s.adminToken });
    expect(disabled.isActive).toBe(false);
    await call(401, 'post', '/api/matches', { token: s.hostToken, body: {} });
    await call(401, 'post', '/api/auth/login', { body: { username: hostUsername, password: hostPassword } });
  });
});
