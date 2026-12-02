/*
 * playPage.js — player screen (play.html).
 * Screen router on match status: lobby → waiting room, running → bidding,
 * finished → results.html. Data comes from the /state poller in api.js.
 */
(function () {
  'use strict';

  const ui = window.bidwarsUi;
  const api = window.bidwarsApi;
  const $ = (id) => document.getElementById(id);

  const session = api.getPlayerSession();
  if (!session) {
    window.location.replace('index.html');
    return;
  }

  const views = { lobby: $('waitingView'), running: $('playView'), lost: $('lostView') };
  function showView(name) {
    for (const [key, node] of Object.entries(views)) node.hidden = key !== name;
    $('hud').hidden = name !== 'running';
    $('timers').hidden = name !== 'running';
  }

  $('meChip').append(ui.playerChip({ nickname: session.nickname }, { isMe: true }));

  const banner = ui.connectionBanner();
  banner.hidden = true;
  $('banner').append(banner);

  const coins = ui.stat({ type: 'coins', value: 0 });
  const score = ui.stat({ type: 'score', value: 0 });
  const roundTimer = ui.timer({ type: 'round', label: 'Round' });
  const matchTimer = ui.timer({ type: 'match', label: 'Match' });
  // Coins last, so they sit in the top-right corner (AC-22); timers get their own strip.
  $('hud').append(score.element, coins.element);
  $('timers').append(roundTimer.element, matchTimer.element);

  let lastState = null;
  let statsReady = false;
  let seenClosed = null; // Set of closed item IDs already announced
  const rows = new Map(); // itemId -> bidRow

  const poller = api.createMatchPoller({
    matchId: session.matchId,
    token: session.token,
    onState: render,
    onConnection: (online) => { banner.hidden = online; },
    onFatal: (error) => {
      api.setPlayerSession(null);
      $('lostMessage').textContent = error.status === 401
        ? 'Your session has expired. Join again with the code on the big screen.'
        : 'That match is no longer available.';
      showView('lost');
    },
  });

  // Countdowns tick between polls, from the server clock (SPEC.md §7).
  setInterval(tickTimers, 200);

  function tickTimers() {
    if (!lastState || lastState.status !== 'running') return;
    const now = poller.now();
    const s = lastState.settings;
    roundTimer.update({
      label: 'Round ' + lastState.currentRound + ' / ' + s.totalRounds,
      remainingMs: new Date(lastState.roundEndsAt).getTime() - now,
      totalMs: s.roundDurationMs,
    });
    matchTimer.update({ remainingMs: new Date(lastState.matchEndsAt).getTime() - now, totalMs: s.durationSeconds * 1000 });
  }

  function render(state) {
    lastState = state;
    if (state.status === 'finished') {
      poller.stop();
      window.location.replace('results.html?matchId=' + encodeURIComponent(state.matchId));
      return;
    }

    if (state.status === 'lobby') {
      renderWaiting(state);
      showView('lobby');
      return;
    }

    showView('running');
    renderStats(state.me);
    announceClosedItems(state);
    renderBidRows(state);
    renderMyBids(state);
    tickTimers();
  }

  function renderWaiting(state) {
    $('waitingCount').textContent = state.players.length + ' / ' + state.settings.maxPlayers + ' players have joined';
    $('waitingPlayers').replaceChildren(...state.players.map((p, i) =>
      ui.playerChip(p, { colorIndex: i, isMe: p.playerId === session.playerId })));
  }

  function renderStats(me) {
    if (!me) return;
    if (!statsReady) {
      // First running poll: show the values without playing the change animation.
      coins.set(me.coins);
      score.set(me.score);
      statsReady = true;
      return;
    }
    coins.update(me.coins);
    score.update(me.score);
  }

  // "You won X" / "Lost to Y" for items I bid on (US-4, AC-8). Items closed before
  // this page loaded are not announced.
  function announceClosedItems(state) {
    if (!seenClosed) {
      seenClosed = new Set(state.closedItems.map((it) => it.itemId));
      return;
    }
    for (const item of state.closedItems) {
      if (seenClosed.has(item.itemId)) continue;
      seenClosed.add(item.itemId);
      if (item.myTotal > 0) ui.itemResultToast(item, session.playerId);
    }
  }

  function renderBidRows(state) {
    const openIds = new Set(state.openItems.map((it) => it.itemId));
    for (const [itemId, row] of rows) {
      if (!openIds.has(itemId)) { row.element.remove(); rows.delete(itemId); }
    }
    const container = $('bidRows');
    for (const item of state.openItems) {
      const existing = rows.get(item.itemId);
      if (existing) { existing.update(item, state.me); continue; }
      const row = ui.bidRow(item, state.me, { onBid: placeBid });
      rows.set(item.itemId, row);
      container.append(row.element);
    }
    $('noItems').hidden = state.openItems.length > 0;
  }

  const statusBadge = {
    pending: { label: 'Pending this round', tone: 'warning' },
    leading: { label: 'Leading', tone: 'success' },
    outbid: { label: 'Outbid', tone: 'danger' },
  };

  function renderMyBids(state) {
    const mine = state.openItems.filter((it) => it.myTotal > 0);
    $('myBids').replaceChildren(...mine.map((it) => {
      const row = document.createElement('div');
      row.className = 'my-bid';
      const points = document.createElement('span');
      points.className = 'my-bid__points';
      points.textContent = it.pointValue + ' pts';
      const total = document.createElement('span');
      total.className = 'my-bid__total';
      total.textContent = 'total ' + it.myTotal;
      row.append(points, total, ui.badge(statusBadge[ui.bidStatus(it, session.playerId)]));
      return row;
    }));
    $('noMyBids').hidden = mine.length > 0;
  }

  async function placeBid(item, amount) {
    try {
      const result = await api.apiRequest(
        '/api/matches/' + encodeURIComponent(session.matchId) + '/items/' + encodeURIComponent(item.itemId) + '/bids',
        { method: 'POST', token: session.token, body: { amount } },
      );
      // Show the charge straight away (AC-8b); the next poll confirms it.
      coins.update(result.coins);
      if (lastState && lastState.me) lastState.me.coins = result.coins;
      const patched = Object.assign({}, item, { myTotal: result.myTotal, myBidThisRound: true });
      const row = rows.get(item.itemId);
      if (row) row.update(patched, lastState && lastState.me);
      poller.refresh();
    } catch (error) {
      if (error.status === 409 || error.status === 422) ui.bidRejectedToast(error.message);
      else ui.showToast({ tone: 'error', title: 'Bid not sent', message: error.message || 'Check your connection and try again.' });
      poller.refresh();
    }
  }
}());
