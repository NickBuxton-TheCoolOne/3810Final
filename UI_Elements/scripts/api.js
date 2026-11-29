/*
 * api.js — Bidwars REST client, session storage and match polling.
 *
 * - apiRequest(): fetch wrapper that sends the Bearer token and turns error
 *   bodies (openapi.yaml `Error`) into an ApiError with status, code and message.
 * - Sessions: player and staff tokens are kept apart (uiComponents.md §6) in
 *   sessionStorage, so each browser tab is its own player. Two tabs = two players.
 * - createMatchPoller(): polls GET /api/matches/{matchId}/state every 400 ms and
 *   keeps a server-clock offset so countdowns don't drift (SPEC.md §7).
 *
 * Exposed as window.bidwarsApi.
 */
(function (root) {
  'use strict';

  const playerKey = 'bidwars.player';
  const staffKey = 'bidwars.staff';
  const pollIntervalMs = 400;
  const failuresBeforeOffline = 3;

  class ApiError extends Error {
    constructor(status, body) {
      super((body && body.message) || 'Request failed (' + status + ')');
      this.name = 'ApiError';
      this.status = status;
      this.code = body && body.code;
    }
  }

  async function apiRequest(path, { method = 'GET', body, token } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = { message: text }; }
    }
    if (!response.ok) throw new ApiError(response.status, data);
    return data;
  }

  // ---------- Sessions ----------

  function readSession(key) {
    try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
  }

  function writeSession(key, value) {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  }

  /** { token, matchId, playerId, nickname } or null. */
  const getPlayerSession = () => readSession(playerKey);
  const setPlayerSession = (session) => writeSession(playerKey, session);

  /** { token, staff: { staffId, username, role, isActive } } or null. */
  const getStaffSession = () => readSession(staffKey);
  const setStaffSession = (session) => writeSession(staffKey, session);

  /** Any token that can read shared pages (results, leaderboard). Staff wins if both exist. */
  function anyToken(matchId) {
    const staff = getStaffSession();
    const player = getPlayerSession();
    if (matchId && player && player.matchId === matchId) return player.token;
    if (staff) return staff.token;
    return player ? player.token : null;
  }

  function queryParam(name) {
    return new URLSearchParams(root.location.search).get(name);
  }

  // ---------- Polling client ----------

  /**
   * Polls match state. Callbacks:
   *   onState(state)        every successful poll
   *   onConnection(online)  when 3 polls in a row fail, and again on recovery
   *   onFatal(error)        401 / 403 / 404: the token can't read this match; polling stops
   * Returns { stop(), now(), refresh() }. now() is the estimated server time in ms.
   */
  function createMatchPoller({ matchId, token, onState, onConnection, onFatal, intervalMs = pollIntervalMs }) {
    let offsetMs = 0;
    let failures = 0;
    let online = true;
    let stopped = false;
    let timer = null;
    let inFlight = false;

    async function poll() {
      if (stopped || inFlight) return;
      inFlight = true;
      const sentAt = Date.now();
      try {
        const state = await apiRequest('/api/matches/' + encodeURIComponent(matchId) + '/state', { token });
        const receivedAt = Date.now();
        // Assume the server stamped serverTime halfway through the round trip.
        offsetMs = new Date(state.serverTime).getTime() - (sentAt + receivedAt) / 2;
        failures = 0;
        if (!online) { online = true; if (onConnection) onConnection(true); }
        if (!stopped && onState) onState(state);
      } catch (error) {
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          stop();
          if (onFatal) onFatal(error);
          return;
        }
        failures += 1;
        if (online && failures >= failuresBeforeOffline) { online = false; if (onConnection) onConnection(false); }
      } finally {
        inFlight = false;
        if (!stopped) timer = setTimeout(poll, intervalMs);
      }
    }

    function stop() {
      stopped = true;
      clearTimeout(timer);
    }

    function refresh() {
      clearTimeout(timer);
      poll();
    }

    poll();
    return { stop, refresh, now: () => Date.now() + offsetMs };
  }

  root.bidwarsApi = {
    ApiError,
    apiRequest,
    getPlayerSession, setPlayerSession,
    getStaffSession, setStaffSession,
    anyToken, queryParam,
    createMatchPoller,
  };
}(window));
