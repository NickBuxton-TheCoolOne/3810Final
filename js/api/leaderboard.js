// js/api/leaderboard.js — All-time leaderboard (openapi.yaml: getLeaderboard).
//
//   GET /api/leaderboard?limit=&offset=
//       Any valid token (Player, Host or Admin). One entry per player per finished
//       match, sorted by score descending, then finishedAt ascending (AC-14).
//       Nicknames are never merged across matches. Returns a page plus the total.
'use strict';
const { authenticate } = require('./authHooks');

const leaderboardQuery = {
  type: 'object',
  properties: {
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
    offset: { type: 'integer', minimum: 0, default: 0 },
  },
};

module.exports = async function leaderboardRoutes(app) {
  const { sql } = app.db;

  app.get('/api/leaderboard', {
    schema: { querystring: leaderboardQuery },
    preHandler: [authenticate],
  }, async (request) => {
    const { limit, offset } = request.query;
    const pool = await app.db.getPool();

    const [{ total }] = (await pool.request()
      .query('SELECT COUNT(*) AS total FROM leaderboardEntry')).recordset;

    // leaderboardEntryId breaks exact ties so pages never overlap or skip rows.
    const { recordset } = await pool.request()
      .input('limit', sql.Int, limit)
      .input('offset', sql.Int, offset)
      .query(`SELECT nickname, score, matchId, finishedAt FROM leaderboardEntry
              ORDER BY score DESC, finishedAt ASC, leaderboardEntryId
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`);

    return {
      entries: recordset.map((row) => ({
        nickname: row.nickname,
        score: row.score,
        matchId: row.matchId,
        finishedAt: new Date(row.finishedAt).toISOString(),
      })),
      total,
      limit,
      offset,
    };
  });
};
