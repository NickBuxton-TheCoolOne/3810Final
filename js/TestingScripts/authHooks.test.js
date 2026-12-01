'use strict';
process.env.SESSION_SECRET = 'test-secret';

const { authenticate, requireRole, requirePlayerInMatch } = require('../api/authHooks');
const { createToken } = require('../api/authTokens');

function fakeReply() {
  const reply = { statusCode: null, body: null };
  reply.code = (c) => { reply.statusCode = c; return reply; };
  reply.send = (b) => { reply.body = b; return reply; };
  return reply;
}

const upper = 'A1B2C3D4-E5F6-4711-8899-AABBCCDDEEFF';
const staffId = '11111111-1111-4111-8111-111111111111';
const matchId = '44444444-4444-4444-8444-444444444444';

// A request with the given Authorization header. The staff lookup answers with `staffRow`
// (null = no such account) and counts how often it ran.
function fakeRequest(authorization, staffRow = null) {
  const lookups = [];
  const req = {
    input: (name, type, value) => { lookups.push(value); return req; },
    query: async () => ({ recordset: staffRow ? [staffRow] : [] }),
  };
  return {
    lookups,
    headers: authorization === undefined ? {} : { authorization },
    server: { db: { getPool: async () => ({ request: () => req }) } },
  };
}

async function runAuthenticate(authorization, staffRow) {
  const request = fakeRequest(authorization, staffRow);
  const reply = fakeReply();
  await authenticate(request, reply);
  return { request, reply };
}

const b64 = (claims) => Buffer.from(JSON.stringify(claims)).toString('base64url');
const playerToken = (claims = {}) => createToken({ kind: 'player', playerId: 'p1', matchId, ...claims });

function withSecret(secret, fn) {
  const saved = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = secret;
  try { return fn(); } finally { process.env.SESSION_SECRET = saved; }
}

function madeAt(msAgo, fn) {
  const spy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() - msAgo);
  try { return fn(); } finally { spy.mockRestore(); }
}

describe('authenticate: rejected tokens get 401 and no staff lookup', () => {
  const unauthorized = { statusCode: 401, error: 'Unauthorized', message: 'Missing, invalid or expired token.' };
  const cases = [
    ['no Authorization header', () => undefined],
    ['an empty header', () => ''],
    ['a non-Bearer scheme', () => `Basic ${playerToken()}`],
    ['Bearer with no token', () => 'Bearer '],
    ['a token with no signature part', () => `Bearer ${playerToken().split('.')[0]}`],
    ['a token that is not base64 JSON', () => 'Bearer not-a-token.at-all'],
    ['a token signed with another secret', () => `Bearer ${withSecret('other-secret', () => playerToken())}`],
    ['a token whose claims were edited after signing', () => {
      const [, sig] = playerToken().split('.');
      return `Bearer ${b64({ kind: 'staff', staffAccountId: staffId, exp: 9999999999 })}.${sig}`;
    }],
    ['a token that has expired (issued 13 hours ago)', () => `Bearer ${madeAt(13 * 60 * 60 * 1000, () => playerToken())}`],
  ];

  test.each(cases)('%s', async (_label, header) => {
    const { request, reply } = await runAuthenticate(header(), { role: 'admin', isActive: true });
    expect(reply.statusCode).toBe(401);
    expect(reply.body).toEqual(unauthorized);
    expect(request.lookups).toHaveLength(0);
    expect(request.auth).toBeUndefined();
  });

  test('a token issued 11 hours ago is still accepted', async () => {
    const { reply } = await runAuthenticate(`Bearer ${madeAt(11 * 60 * 60 * 1000, () => playerToken())}`);
    expect(reply.statusCode).toBeNull();
  });
});

describe('authenticate: staff accounts are re-checked on every request', () => {
  const staffHeader = (claims = {}) => `Bearer ${createToken({ kind: 'staff', staffAccountId: staffId, ...claims })}`;

  test('401 when the account no longer exists', async () => {
    const { request, reply } = await runAuthenticate(staffHeader(), null);
    expect(request.lookups).toEqual([staffId]);
    expect(reply.statusCode).toBe(401);
  });

  test('401 when the account is disabled (AC-21)', async () => {
    const { reply } = await runAuthenticate(staffHeader(), { role: 'host', isActive: false });
    expect(reply.statusCode).toBe(401);
  });

  test('the role comes from the database, not from the token', async () => {
    const { request, reply } = await runAuthenticate(staffHeader({ role: 'admin' }), { role: 'host', isActive: true });
    expect(reply.statusCode).toBeNull();
    expect(request.auth.role).toBe('host');
  });
});

describe('authenticate: player tokens', () => {
  test('a valid player token is accepted as role player without a staff lookup', async () => {
    const { request, reply } = await runAuthenticate(`Bearer ${playerToken()}`);
    expect(reply.statusCode).toBeNull();
    expect(request.lookups).toHaveLength(0);
    expect(request.auth).toMatchObject({ role: 'player', playerId: 'p1', matchId });
  });

  test('a player token cannot claim a staff role', async () => {
    const { request } = await runAuthenticate(`Bearer ${playerToken({ role: 'admin' })}`);
    expect(request.auth.role).toBe('player');
  });
});

describe('requireRole', () => {
  const check = async (role, allowed) => {
    const reply = fakeReply();
    await requireRole(...allowed)({ auth: { role } }, reply);
    return reply;
  };

  test('lets a listed role through', async () => {
    expect((await check('host', ['host', 'admin'])).statusCode).toBeNull();
  });

  test.each([
    ['player', ['host', 'admin']],
    ['host', ['admin']],
    ['admin', ['player']],
  ])('403 for %s when only %j may pass', async (role, allowed) => {
    const reply = await check(role, allowed);
    expect(reply.statusCode).toBe(403);
    expect(reply.body).toEqual({ statusCode: 403, error: 'Forbidden', message: 'Your role may not perform this action.' });
  });
});

describe('requirePlayerInMatch', () => {
  test('allows a player whose token matchId differs only in case', async () => {
    const reply = fakeReply();
    await requirePlayerInMatch(
      { auth: { role: 'player', matchId: upper }, params: { matchId: upper.toLowerCase() } },
      reply,
    );
    expect(reply.statusCode).toBeNull();
  });

  test('returns 404 for a player on another match', async () => {
    const reply = fakeReply();
    await requirePlayerInMatch(
      { auth: { role: 'player', matchId: upper }, params: { matchId: '00000000-0000-0000-0000-000000000000' } },
      reply,
    );
    expect(reply.statusCode).toBe(404);
  });

  test('returns 404 for a player when the route has no matchId', async () => {
    const reply = fakeReply();
    await requirePlayerInMatch({ auth: { role: 'player', matchId: upper }, params: {} }, reply);
    expect(reply.statusCode).toBe(404);
  });

  test('ignores staff roles', async () => {
    const reply = fakeReply();
    await requirePlayerInMatch({ auth: { role: 'host' }, params: { matchId: upper } }, reply);
    expect(reply.statusCode).toBeNull();
  });
});
