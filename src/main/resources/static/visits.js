(() => {
  const byId = (id) => document.getElementById(id);
  const auth = window.plannerAuth;
  const dialog = byId('visit-dialog');
  const form = byId('visit-form');
  const sessionSelect = byId('visit-session');
  const visitDate = byId('visit-date');
  const visitStart = byId('visit-start');
  const visitEnd = byId('visit-end');
  const otherEndDate = byId('visit-other-end-date');
  const visitEndDate = byId('visit-end-date');
  const clearTime = byId('clear-visit-time');
  const statuses = {WANT_TO_VISIT: 'Хочу посетить', PLANNED: 'Запланировано', VISITED: 'Посещено'};
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const minuteMs = 60_000;
  const dayMs = 86_400_000;
  let visits = [];
  let ready = false;
  let loading = false;
  let busy = false;
  let accountVersion = 0;
  let listRequest = 0;
  let editorRequest = 0;
  let editing = null;

  byId('schedule-timezone').textContent = 'Время посещений — ' + zone + ' (часовой пояс вашего устройства).';

  function updateCatalogButtons() {
    for (const button of document.querySelectorAll('.visit-action')) button.disabled = busy || !ready;
    for (const button of document.querySelectorAll('[data-save-event]')) {
      const saved = visits.some((visit) => visit.event.id === Number(button.dataset.saveEvent));
      button.textContent = saved ? 'В расписании — изменить' : 'Добавить в расписание';
      button.disabled = busy || Boolean(auth.user && !ready);
    }
  }

  function render() {
    const user = auth.user;
    byId('schedule-tools').hidden = !user;
    byId('schedule-login').hidden = Boolean(user);
    byId('refresh-visits').hidden = !user;
    byId('refresh-visits').disabled = busy || loading;
    byId('visits').replaceChildren();
    if (!user) {
      byId('schedule-notice').textContent = 'Войдите, чтобы составить личное расписание.';
      updateCatalogButtons();
      return;
    }
    const filter = byId('visit-filter').value;
    const shown = visits.filter((visit) => !filter || visit.status === filter);
    let previousDay;
    let group;
    for (const visit of shown) {
      const day = visit.startAt ? new Date(visit.startAt).toLocaleDateString('ru-RU', {dateStyle: 'long'}) : 'Без выбранного времени';
      if (day !== previousDay) {
        byId('visits').append(element('h3', day));
        group = element('div', '');
        group.className = 'event-grid';
        byId('visits').append(group);
        previousDay = day;
      }
      const card = element('article', '');
      card.className = 'event-card';
      const status = element('p', statuses[visit.status]);
      status.className = 'visit-status';
      card.append(element('h4', visit.event.title), status,
        element('p', visit.startAt ? time(visit.startAt) + ' — ' + time(visit.endAt) : 'Время посещения не задано.'),
        element('p', [visit.event.city, visit.event.place, visit.event.address].filter(Boolean).join(', ')));
      if (!visit.event.isActive) {
        const warning = element('p', 'Событие отсутствует в актуальном каталоге. Уточните сведения у организатора.');
        warning.className = 'warning';
        card.append(warning);
      }
      if (visit.hasConflict) {
        const warning = element('p', 'Есть пересечение с другим запланированным посещением.'
          + (visit.conflictAccepted ? ' Сохранение с пересечением подтверждено.' : ' Проверьте время в расписании.'));
        warning.className = 'warning';
        card.append(warning);
      }
      const actions = element('div', '');
      actions.className = 'visit-actions';
      const change = element('button', 'Изменить');
      const remove = element('button', 'Удалить');
      const detail = element('button', 'О событии');
      for (const button of [change, remove, detail]) {
        button.type = 'button';
        button.className = 'visit-action secondary-button';
        button.disabled = busy;
      }
      change.addEventListener('click', () => openEditor(visit.event.id, visit));
      remove.addEventListener('click', () => removeVisit(visit));
      detail.addEventListener('click', () => showDetail(visit.event.id));
      actions.append(change, remove, detail);
      card.append(actions, source(visit.event.siteUrl));
      group.append(card);
    }
    if (ready) byId('schedule-notice').textContent = shown.length ? 'Посещений: ' + shown.length
      : filter ? 'Посещений с выбранным статусом пока нет.' : 'Расписание пока пустое. Добавьте мероприятие из каталога.';
    updateCatalogButtons();
  }

  async function loadVisits(message = '') {
    if (!auth.user) return;
    const current = ++listRequest;
    const version = accountVersion;
    loading = true;
    byId('refresh-visits').disabled = true;
    byId('schedule-notice').textContent = 'Загрузка расписания…';
    try {
      const data = await auth.request('/api/visits');
      if (current !== listRequest || version !== accountVersion) return;
      visits = data;
      ready = true;
      render();
      if (message) byId('schedule-notice').textContent = message;
    } catch (error) {
      if (current !== listRequest || version !== accountVersion) return;
      ready = false;
      byId('schedule-notice').textContent = error.message;
      if (error.status === 401) auth.refresh();
      updateCatalogButtons();
    } finally {
      if (current === listRequest && version === accountVersion) {
        loading = false;
        byId('refresh-visits').disabled = busy;
      }
    }
  }

  function setBusy(value) {
    busy = value;
    for (const id of ['close-visit', 'visit-status', 'visit-session', 'visit-period', 'accept-conflict', 'save-visit'])
      byId(id).disabled = value;
    for (const button of document.querySelectorAll('.visit-action')) button.disabled = value;
    byId('refresh-visits').disabled = value || loading;
    form.setAttribute('aria-busy', String(value));
    updateCatalogButtons();
  }

  function clearConflicts() {
    byId('visit-conflicts').hidden = true;
    byId('visit-conflict-list').replaceChildren();
    byId('accept-conflict').checked = false;
  }

  function updateTimeFields() {
    const planned = byId('visit-status').value === 'PLANNED';
    const hasTime = Boolean(visitStart.value || visitEnd.value);
    visitDate.required = visitStart.required = visitEnd.required = planned || hasTime;
    byId('visit-end-date-field').hidden = !otherEndDate.checked;
    visitEndDate.required = otherEndDate.checked && (planned || hasTime);
    clearTime.hidden = planned || !(hasTime || visitDate.value || otherEndDate.checked);
  }

  function localDateTime(formatter, instant) {
    const {year, month, day, hour, minute} = Object.fromEntries(
      formatter.formatToParts(instant).map(({type, value}) => [type, value]));
    return year.padStart(4, '0') + '-' + month + '-' + day + 'T' + hour + ':' + minute;
  }

  function resolveTime(date, clock, reference) {
    if (!clock) return null;
    const value = date + 'T' + clock.slice(0, 5);
    const {formatter} = editing;
    if (reference && localDateTime(formatter, Date.parse(reference)) === value) return reference;
    const utc = Date.parse(value + 'Z');
    if (!Number.isFinite(utc)) throw new Error('Проверьте дату и время посещения.');

    // Sample both sides of daylight-saving changes. For a repeated hour without
    // a source timestamp, use its first occurrence.
    const possible = [utc - dayMs, utc, utc + dayMs].map((probe) => {
      const offset = Date.parse(localDateTime(formatter, probe) + 'Z') - probe;
      return utc - offset;
    }).sort((a, b) => a - b);
    const instant = possible.find((candidate) => localDateTime(formatter, candidate) === value);
    if (instant === undefined) throw new Error('Это время пропущено при переводе часов. Выберите другое время.');
    return new Date(instant).toISOString();
  }

  function setVisitTime(range, saved = false) {
    const {startAt, endAt, hasStartTime = true, hasEndTime = true, isEndless = false} = range ?? {};
    const {formatter} = editing;
    const [startDate, startClock] = startAt ? localDateTime(formatter, Date.parse(startAt)).split('T') : ['', ''];
    const [endDate, endClock] = endAt && !isEndless ? localDateTime(formatter, Date.parse(endAt)).split('T') : ['', ''];
    const asMinute = (value) => new Date(Math.floor(Date.parse(value) / minuteMs) * minuteMs).toISOString();
    const startReference = startClock && hasStartTime ? (saved ? startAt : asMinute(startAt)) : null;
    let endReference = endClock && hasEndTime ? (saved ? endAt : asMinute(endAt)) : null;
    if (!saved && startReference && endReference && Date.parse(endReference) <= Date.parse(startReference)) {
      endReference = null;
    }

    editing.referenceTimes = {startAt: startReference, endAt: endReference};
    visitDate.value = startDate || endDate;
    visitStart.value = startReference ? startClock : '';
    visitEnd.value = endReference ? endClock : '';
    otherEndDate.checked = Boolean(startDate && endDate && startDate !== endDate);
    visitEndDate.value = otherEndDate.checked ? endDate : '';
    onTimeChange();
  }

  function sessionText(session, formatter, dateLabel) {
    const clockText = (value, hasTime) => dateLabel.format(Date.parse(value))
      + (hasTime ? ', ' + localDateTime(formatter, Date.parse(value)).split('T')[1] : '');
    if (!session.startAt) return session.endAt && !session.isEndless
      ? 'До ' + clockText(session.endAt, session.hasEndTime)
      : 'Время сеанса уточняется';
    const start = clockText(session.startAt, session.hasStartTime);
    if (!session.endAt || session.isEndless) return start;
    const [startDate] = localDateTime(formatter, Date.parse(session.startAt)).split('T');
    const [endDate, endTime] = localDateTime(formatter, Date.parse(session.endAt)).split('T');
    if (startDate === endDate) return session.hasEndTime ? start + ' — ' + endTime : start;
    return start + ' — ' + clockText(session.endAt, session.hasEndTime);
  }

  function renderSessions(preferredStart) {
    const {event, visit, formatter} = editing;
    const sessions = event.sessions;
    const years = new Set(sessions.flatMap((session) => [session.startAt, session.endAt])
      .filter(Boolean).map((value) => localDateTime(formatter, Date.parse(value)).slice(0, 4)));
    const dateLabel = new Intl.DateTimeFormat('ru-RU', {
      timeZone: event.timezone, day: '2-digit', month: '2-digit',
      year: sessions.length > 1 && years.size === 1 ? undefined : 'numeric'
    });
    const labels = sessions.map((session) => sessionText(session, formatter, dateLabel));
    const summary = byId('visit-session-summary');
    summary.hidden = sessions.length !== 1;
    summary.textContent = sessions.length === 1 ? 'Сеанс мероприятия · ' + labels[0] : '';
    byId('visit-session-choice').hidden = sessions.length < 2;
    sessionSelect.replaceChildren(...labels.map((label, index) => new Option(label, index)));

    const savedStart = Date.parse(visit?.startAt);
    const saved = sessions.findIndex((session) => Date.parse(session.startAt) <= savedStart
      && (session.isEndless || Date.parse(session.endAt ?? session.startAt) >= savedStart));
    const preferred = sessions.findIndex((session) => session.startAt && session.startAt === preferredStart);
    const now = Date.now();
    const upcoming = sessions.findIndex((session) => session.isEndless || Date.parse(session.endAt ?? session.startAt) >= now);
    const selected = [saved, preferred, upcoming].find((index) => index >= 0) ?? 0;
    sessionSelect.selectedIndex = selected;
    return sessions[selected];
  }

  function onTimeChange() {
    updateTimeFields();
    clearConflicts();
    byId('visit-notice').textContent = '';
  }

  async function openEditor(eventId, visit = null, preferredStart) {
    if (busy) return;
    if (!auth.user) { auth.openLogin(); return; }
    if (!ready) return;
    const current = ++editorRequest;
    const version = accountVersion;
    editing = null;
    form.hidden = true;
    byId('visit-title').textContent = visit ? 'Изменить посещение' : 'Добавить в расписание';
    byId('visit-event-title').textContent = 'Загрузка мероприятия…';
    byId('visit-availability').textContent = '';
    if (!dialog.open) dialog.showModal();
    try {
      const event = await auth.request('/api/events/' + eventId);
      if (current !== editorRequest || version !== accountVersion) return;
      byId('visit-event-title').textContent = event.title;
      if (!event.isActive) {
        byId('visit-availability').textContent = 'Событие отсутствует в актуальном каталоге. Уточните сведения у организатора.';
        if (!visit) return;
      }
      const formatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: event.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      });
      editing = {visit, event, formatter};
      form.reset();
      byId('visit-status').value = visit?.status || 'WANT_TO_VISIT';
      byId('visit-timezone').textContent = 'Часовой пояс мероприятия — ' + event.city + ' (' + event.timezone + ').';
      const session = renderSessions(preferredStart);
      setVisitTime(visit ?? session, Boolean(visit));
      form.hidden = false;
      byId('visit-status').focus();
    } catch (error) {
      if (current === editorRequest && version === accountVersion) byId('visit-event-title').textContent = error.message;
    }
  }

  async function removeVisit(visit) {
    if (busy || !window.confirm('Удалить «' + visit.event.title + '» из расписания?')) return;
    const version = accountVersion;
    setBusy(true);
    try {
      await auth.mutate('/api/visits/' + visit.id, 'DELETE');
      if (version === accountVersion) await loadVisits('Посещение удалено из расписания.');
    } catch (error) {
      if (version === accountVersion) {
        byId('schedule-notice').textContent = error.message;
        if (error.status === 401) auth.refresh();
      }
    } finally { if (version === accountVersion) setBusy(false); }
  }

  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-save-event]');
    if (!button || button.disabled) return;
    const eventId = Number(button.dataset.saveEvent);
    openEditor(eventId, visits.find((visit) => visit.event.id === eventId), button.dataset.sessionStart);
  });
  byId('schedule-login').addEventListener('click', () => auth.openLogin());
  byId('refresh-visits').addEventListener('click', () => loadVisits());
  byId('visit-filter').addEventListener('change', render);
  byId('close-visit').addEventListener('click', () => { if (!busy) dialog.close(); });
  dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => { editorRequest++; editing = null; clearConflicts(); form.reset(); });
  for (const input of [byId('visit-status'), visitDate, visitStart, visitEnd, visitEndDate, otherEndDate]) {
    input.addEventListener('input', onTimeChange);
  }
  sessionSelect.addEventListener('change', () => {
    if (editing) setVisitTime(editing.event.sessions[sessionSelect.selectedIndex]);
  });
  clearTime.addEventListener('click', () => {
    if (editing) {
      setVisitTime(null);
      visitDate.focus();
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || !editing || !form.reportValidity()) return;
    if (!byId('visit-conflicts').hidden && !byId('accept-conflict').checked) {
      byId('visit-notice').textContent = 'Измените время или подтвердите сохранение с пересечением.';
      return;
    }
    const state = editing;
    const version = accountVersion;
    const data = {status: byId('visit-status').value, acceptConflict: byId('accept-conflict').checked};
    const endDate = otherEndDate.checked ? visitEndDate.value : visitDate.value;
    try {
      data.startAt = resolveTime(visitDate.value, visitStart.value, state.referenceTimes.startAt);
      data.endAt = resolveTime(endDate, visitEnd.value, state.referenceTimes.endAt);
    } catch (error) {
      byId('visit-notice').textContent = error.message;
      return;
    }
    if (!state.visit) data.eventId = state.event.id;
    setBusy(true);
    byId('visit-notice').textContent = 'Сохранение…';
    try {
      await auth.mutate(state.visit ? '/api/visits/' + state.visit.id : '/api/visits', state.visit ? 'PATCH' : 'POST', data);
      if (version !== accountVersion) return;
      dialog.close();
      await loadVisits('Посещение сохранено в расписании.');
    } catch (error) {
      if (version !== accountVersion) return;
      byId('visit-notice').textContent = error.message;
      if (error.status === 409 && error.data?.code === 'TIME_CONFLICT') {
        byId('visit-conflict-list').replaceChildren(...error.data.conflicts.map((visit) =>
          element('li', visit.title + ': ' + time(visit.startAt) + ' — ' + time(visit.endAt))));
        byId('accept-conflict').checked = false;
        byId('visit-conflicts').hidden = false;
      }
      if (error.status === 409 && error.data?.code !== 'TIME_CONFLICT') loadVisits();
      if (error.status === 401) auth.refresh();
    } finally { if (version === accountVersion) setBusy(false); }
  });

  document.addEventListener('planner:account-changed', () => {
    accountVersion++;
    listRequest++;
    editorRequest++;
    visits = [];
    ready = loading = false;
    if (dialog.open) dialog.close();
    editing = null;
    setBusy(false);
    byId('visit-filter').value = '';
    render();
    if (auth.user) loadVisits();
  });
  document.addEventListener('planner:catalog-rendered', updateCatalogButtons);
  document.addEventListener('planner:catalog-updated', () => { if (auth.user && !busy) loadVisits(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && auth.user && !busy) loadVisits(); });
  render();
  if (auth.user) loadVisits();
})();
