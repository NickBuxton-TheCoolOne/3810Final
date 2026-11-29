/*
 * staffHeader.js — shared header bits for staff pages: role badge, links and
 * sign out. bidwarsStaffHeader(container, { requireRole }) returns the staff
 * session, or null after redirecting to staffLogin.html when there isn't one.
 */
(function () {
  'use strict';

  window.bidwarsStaffHeader = function (container, { requireRole } = {}) {
    const ui = window.bidwarsUi;
    const api = window.bidwarsApi;
    const session = api.getStaffSession();
    if (!session || (requireRole && session.staff.role !== requireRole)) {
      window.location.replace('staffLogin.html?switch');
      return null;
    }

    const link = (href, text) => {
      const a = document.createElement('a');
      a.className = 'link';
      a.href = href;
      a.textContent = text;
      return a;
    };

    container.append(
      link('createMatch.html', 'New match'),
      link('leaderboard.html', 'Leaderboard'),
    );
    if (session.staff.role === 'admin') container.append(link('admin.html', 'Hosts'));
    container.append(
      ui.badge({ label: session.staff.role + ' · ' + session.staff.username, tone: 'accent' }),
      ui.button({
        label: 'Sign out',
        style: 'ghost',
        onClick: () => { api.setStaffSession(null); window.location.href = 'staffLogin.html?switch'; },
      }),
    );
    return session;
  };
}());
