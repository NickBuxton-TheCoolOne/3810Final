'use strict';
// OpenAPI contract tests (AGENTS.md §2). Every operation in openapi.yaml is called for each
// status code it documents, and jest-openapi checks the real response against the spec:
// the path and method exist, the status is declared, and the body matches its schema.
// Run on their own with `npm run test:contract`. No live SQL Server or Redis: the db and
// queue modules are mocked, and each test scripts what the fake SQL returns.

process.env.SESSION_SECRET = 'test-secret';

jest.mock('../config/db', () => {
  class Transaction {
    constructor() {
      this.begin = jest.fn().mockResolvedValue();
      this.commit = jest.fn().mockResolvedValue();
      this.rollback = jest.fn().mockResolvedValue();
      this.request = jest.fn(() => global.fakeSql.makeRequest());
    }
  }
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

const path = require('path');
const request = require('supertest');
const jestOpenAPI = require('jest-openapi').default;
const db = require('../config/db');
const { createToken, hashPassword } = require('../api/authTokens');
const { buildApp } = require('../server');

jestOpenAPI(path.join(__dirname, '..', '..', 'openapi.yaml'));

const hostId = '11111111-1111-4111-8111-111111111111';
const otherHostId = '22222222-2222-4222-8222-222222222222';
const adminId = '33333333-3333-4333-8333-333333333333';
const matchId = '44444444-4444-4444-8444-444444444444';
const otherMatchId = '99999999-9999-4999-8999-999999999999';
const p1 = '55555555-5555-4555-8555-555555555555';
const p2 = '66666666-6666-4666-8666-666666666666';
const itemId = '77777777-7777-4777-8777-777777777777';
const closedItemId = '88888888-8888-4888-8888-888888888888';
const bidId = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';

const roles = { [hostId]: 'host', [otherHostId]: 'host', [adminId]: 'admin' };

// Fake SQL: the auth hook's staff lookup is answered from `roles`; every other query takes the
// next scripted result (an object, or an Error to throw).
global.fakeSql = {
  results: [],
  makeRequest() {
    const inputs = {};
    const req = {
      input: jest.fn((name, type, value) => { inputs[name] = value; return req; }),
      query: jest.fn(async (text) => {
        if (text.includes('FROM staffAccount WHERE staffAccountId = @staffAccountId')) {
          const role = roles[inputs.staffAccountId];
          return { recordset: role ? [{ role, isActive: true }] : [] };
        }
        const next = global.fakeSql.results.shift();
        if (next instanceof Error) throw next;
        return next;
      }),
    };
    return req;
  },
};
const script = (...results) => global.fakeSql.results.push(...results);
const rows = (...recordset) => ({ recordset });
const duplicateKey = () => Object.assign(new Error('duplicate key'), { number: 2627 });

const staff = (id) => `Bearer ${createToken({ kind: 'staff', staffAccountId: id })}`;
const player = (forMatch = matchId) => `Bearer ${createToken({ kind: 'player', playerId: p1, matchId: forMatch })}`;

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
    finishedAt: null,
    ...overrides,
  };
}
const runningRow = (overrides = {}) => matchRow({
  status: 'running',
  startedAt: new Date('2026-11-27T10:00:00Z'),
  endsAt: new Date('2026-11-27T10:03:00Z'),
  ...overrides,
});
const finishedRow = (overrides = {}) => runningRow({
  status: 'finished', finishedAt: new Date('2026-11-27T10:03:00Z'), ...overrides,
});
const hostRow = (overrides = {}) => ({
  staffAccountId: hostId, username: 'hostOne', role: 'host', isActive: true, ...overrides,
});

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
});

// Send a request and check both the status and the response against openapi.yaml.
async function expectContract(status, method, url, { auth, body } = {}) {
  let req = request(app.server)[method](url);
  if (auth) req = req.set('Authorization', auth);
  if (body !== undefined) req = req.send(body);
  const res = await req;
  expect(res.status).toBe(status);
  expect(res).toSatisfyApiSpec();
  // Every scripted SQL result was used, so the request took the path the test meant.
  expect(global.fakeSql.results).toHaveLength(0);
  return res;
}

describe('contract check itself', () => {
  test('rejects a response that breaks the spec', async () => {
    const bad = require('fastify')();
    bad.get('/healthz', async () => ({ status: 'not-ok' }));
    await bad.ready();
    const res = await request(bad.server).get('/healthz');
    expect(res).not.toSatisfyApiSpec();
    await bad.close();
  });
});

describe('getHealth: GET /healthz', () => {
  test('200', async () => {
    await expectContract(200, 'get', '/healthz');
  });
});

describe('login: POST /api/auth/login', () => {
  const url = '/api/auth/login';

  test('200', async () => {
    script(rows({ ...hostRow(), passwordHash: await hashPassword('correct horse') }));
    await expectContract(200, 'post', url, { body: { username: 'hostOne', password: 'correct horse' } });
  });

  test('400', async () => {
    await expectContract(400, 'post', url, { body: { username: 'hostOne' } });
  });

  test('401', async () => {
    script(rows());
    await expectContract(401, 'post', url, { body: { username: 'nobody', password: 'whatever' } });
  });
});

describe('createMatch: POST /api/matches', () => {
  const url = '/api/matches';

  test('201', async () => {
    script(rows(matchRow()));
    await expectContract(201, 'post', url, { auth: staff(hostId), body: { durationSeconds: 180 } });
  });

  test('400', async () => {
    await expectContract(400, 'post', url, { auth: staff(hostId), body: { durationSeconds: 3 } });
  });

  test('401', async () => {
    await expectContract(401, 'post', url, { body: {} });
  });

  test('403', async () => {
    await expectContract(403, 'post', url, { auth: player(), body: {} });
  });
});

describe('joinMatch: POST /api/matches/join', () => {
  const url = '/api/matches/join';
  const body = { joinCode: 'abc234', nickname: 'Alice' };

  test('201', async () => {
    script(rows(matchRow()), rows(), rows({ matchPlayerId: p1, nickname: 'Alice' }));
    await expectContract(201, 'post', url, { body });
  });

  test('400', async () => {
    await expectContract(400, 'post', url, { body: { joinCode: 'ABC234' } });
  });

  test('404', async () => {
    script(rows());
    await expectContract(404, 'post', url, { body });
  });

  test('409', async () => {
    script(rows(matchRow({ playerCount: 8 })));
    await expectContract(409, 'post', url, { body });
  });
});

describe('startMatch: POST /api/matches/{matchId}/start', () => {
  const url = `/api/matches/${matchId}/start`;

  test('200', async () => {
    script(rows(matchRow()), rows(runningRow()));
    await expectContract(200, 'post', url, { auth: staff(hostId) });
  });

  test('401', async () => {
    await expectContract(401, 'post', url);
  });

  test('403', async () => {
    script(rows(matchRow({ hostId: otherHostId })));
    await expectContract(403, 'post', url, { auth: staff(hostId) });
  });

  test('404', async () => {
    script(rows());
    await expectContract(404, 'post', url, { auth: staff(adminId) });
  });

  test('409', async () => {
    script(rows(matchRow({ playerCount: 1 })));
    await expectContract(409, 'post', url, { auth: staff(hostId) });
  });
});

describe('endMatch: POST /api/matches/{matchId}/end', () => {
  const url = `/api/matches/${matchId}/end`;

  test('200', async () => {
    // Lock, claim rounds, open items, bids, item update, score update, finish, reload.
    script(
      rows(runningRow()),
      rows({ roundNumber: 4 }),
      rows({ itemId, pointValue: 40, roundsLeft: 3, currentBid: 2, currentBidHolderId: p1 }),
      rows({ itemId, matchPlayerId: p1, amount: 2, receivedAt: new Date() }),
      { rowsAffected: [1] },
      { rowsAffected: [1] },
      { rowsAffected: [1] },
      rows(finishedRow()),
    );
    await expectContract(200, 'post', url, { auth: staff(hostId) });
  });

  test('401', async () => {
    await expectContract(401, 'post', url);
  });

  test('403', async () => {
    script(rows(runningRow({ hostId: otherHostId })));
    await expectContract(403, 'post', url, { auth: staff(hostId) });
  });

  test('404', async () => {
    script(rows());
    await expectContract(404, 'post', url, { auth: staff(adminId) });
  });

  test('409', async () => {
    script(rows(matchRow()));
    await expectContract(409, 'post', url, { auth: staff(hostId) });
  });
});

describe('getMatchState: GET /api/matches/{matchId}/state', () => {
  const url = `/api/matches/${matchId}/state`;
  const players = [
    { matchPlayerId: p1, nickname: 'Alice', coins: 12, score: 4 },
    { matchPlayerId: p2, nickname: 'Bob', coins: 30, score: 0 },
  ];
  const items = [
    {
      itemId, pointValue: 60, spawnRound: 1, lifetimeRounds: 3, roundsLeft: 2, status: 'open',
      currentBid: 9, closedRound: null, currentBidHolderId: p2, currentBidHolderNickname: 'Bob',
      winnerPlayerId: null, winnerNickname: null,
    },
    {
      itemId: closedItemId, pointValue: 40, spawnRound: 1, lifetimeRounds: 1, roundsLeft: 0, status: 'closed',
      currentBid: 5, closedRound: 1, currentBidHolderId: p1, currentBidHolderNickname: 'Alice',
      winnerPlayerId: p1, winnerNickname: 'Alice',
    },
  ];
  // Match, latest round, players, items.
  const scriptRunning = () => script(
    rows(runningRow()),
    rows({ roundNumber: 2, endsAt: new Date('2026-11-27T10:00:14Z') }),
    rows(...players),
    rows(...items),
  );

  test('200 for a player (own bids, no join code)', async () => {
    scriptRunning();
    script(rows({ itemId, myTotal: 3, bidThisRound: 1 }));
    await expectContract(200, 'get', url, { auth: player() });
  });

  test('200 for the owning host (join code, no own bids)', async () => {
    scriptRunning();
    await expectContract(200, 'get', url, { auth: staff(hostId) });
  });

  test('200 in the lobby (no round yet)', async () => {
    script(rows(matchRow()), rows(), rows(...players), rows());
    await expectContract(200, 'get', url, { auth: staff(hostId) });
  });

  test('401', async () => {
    await expectContract(401, 'get', url);
  });

  test('403', async () => {
    script(rows(runningRow({ hostId: otherHostId })));
    await expectContract(403, 'get', url, { auth: staff(hostId) });
  });

  test('404', async () => {
    await expectContract(404, 'get', url, { auth: player(otherMatchId) });
  });
});

describe('placeBid: POST /api/matches/{matchId}/items/{itemId}/bids', () => {
  const url = `/api/matches/${matchId}/items/${itemId}/bids`;
  const running = () => rows({ status: 'running', endsAt: new Date(Date.now() + 60000) });
  // Match, item, round, player's coins, player's prior bids on the item.
  const scriptChecks = ({ coins = 10, currentBid = 5 } = {}) => script(
    running(),
    rows({ status: 'open', currentBid }),
    rows({ roundNumber: 3 }),
    rows({ coins }),
    rows({ total: 0, bidThisRound: 0 }),
  );

  test('201', async () => {
    scriptChecks();
    script(rows({ bidId, receivedAt: new Date() }), rows({ coins: 4 }));
    await expectContract(201, 'post', url, { auth: player(), body: { amount: 6 } });
  });

  test('400', async () => {
    await expectContract(400, 'post', url, { auth: player(), body: { amount: 0 } });
  });

  test('401', async () => {
    await expectContract(401, 'post', url, { body: { amount: 6 } });
  });

  test('403', async () => {
    await expectContract(403, 'post', url, { auth: staff(adminId), body: { amount: 6 } });
  });

  test('404', async () => {
    await expectContract(404, 'post', `/api/matches/${otherMatchId}/items/${itemId}/bids`, {
      auth: player(), body: { amount: 6 },
    });
  });

  test('409', async () => {
    script(running(), rows({ status: 'closed', currentBid: 5 }), rows({ roundNumber: 3 }));
    await expectContract(409, 'post', url, { auth: player(), body: { amount: 6 } });
  });

  test('422', async () => {
    scriptChecks({ coins: 2 });
    await expectContract(422, 'post', url, { auth: player(), body: { amount: 6 } });
  });
});

describe('getMatchResults: GET /api/matches/{matchId}/results', () => {
  const url = `/api/matches/${matchId}/results`;

  test('200', async () => {
    // Match, total rounds, players, won items, coins spent.
    script(
      rows(finishedRow()),
      rows({ totalRounds: 3 }),
      rows({ matchPlayerId: p1, nickname: 'Alice', score: 50 }, { matchPlayerId: p2, nickname: 'Bob', score: 20 }),
      rows({ winnerPlayerId: p1, pointValue: 50, closedRound: 2 }, { winnerPlayerId: p2, pointValue: 20, closedRound: 3 }),
      rows({ matchPlayerId: p1, coinsSpent: 12 }),
    );
    await expectContract(200, 'get', url, { auth: player() });
  });

  test('401', async () => {
    await expectContract(401, 'get', url);
  });

  test('403', async () => {
    script(rows(finishedRow({ hostId: otherHostId })));
    await expectContract(403, 'get', url, { auth: staff(hostId) });
  });

  test('404', async () => {
    await expectContract(404, 'get', url, { auth: player(otherMatchId) });
  });

  test('409', async () => {
    script(rows(runningRow()));
    await expectContract(409, 'get', url, { auth: player() });
  });
});

describe('getLeaderboard: GET /api/leaderboard', () => {
  test('200', async () => {
    script(
      rows({ total: 1 }),
      rows({ nickname: 'Alice', score: 50, matchId, finishedAt: new Date('2026-11-27T10:03:00Z') }),
    );
    await expectContract(200, 'get', '/api/leaderboard?limit=10&offset=0', { auth: player() });
  });

  test('400', async () => {
    await expectContract(400, 'get', '/api/leaderboard?limit=0', { auth: player() });
  });

  test('401', async () => {
    await expectContract(401, 'get', '/api/leaderboard');
  });
});

describe('listHosts: GET /api/admin/hosts', () => {
  const url = '/api/admin/hosts';

  test('200', async () => {
    script(rows(hostRow(), hostRow({ staffAccountId: otherHostId, username: 'hostTwo', isActive: false })));
    await expectContract(200, 'get', url, { auth: staff(adminId) });
  });

  test('401', async () => {
    await expectContract(401, 'get', url);
  });

  test('403', async () => {
    await expectContract(403, 'get', url, { auth: staff(hostId) });
  });
});

describe('createHost: POST /api/admin/hosts', () => {
  const url = '/api/admin/hosts';
  const body = { username: 'hostThree', password: 'long enough' };

  test('201', async () => {
    script(rows(hostRow({ username: 'hostThree' })));
    await expectContract(201, 'post', url, { auth: staff(adminId), body });
  });

  test('400', async () => {
    await expectContract(400, 'post', url, { auth: staff(adminId), body: { username: 'hostThree', password: 'short' } });
  });

  test('401', async () => {
    await expectContract(401, 'post', url, { body });
  });

  test('403', async () => {
    await expectContract(403, 'post', url, { auth: staff(hostId), body });
  });

  test('409', async () => {
    script(duplicateKey());
    await expectContract(409, 'post', url, { auth: staff(adminId), body });
  });
});

describe('disableHost: POST /api/admin/hosts/{hostId}/disable', () => {
  const url = `/api/admin/hosts/${hostId}/disable`;

  test('200', async () => {
    script(rows(hostRow({ isActive: false })));
    await expectContract(200, 'post', url, { auth: staff(adminId) });
  });

  test('401', async () => {
    await expectContract(401, 'post', url);
  });

  test('403', async () => {
    await expectContract(403, 'post', url, { auth: staff(hostId) });
  });

  test('404', async () => {
    script(rows());
    await expectContract(404, 'post', url, { auth: staff(adminId) });
  });
});
