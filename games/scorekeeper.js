// Shared by the game scorekeepers. The first half (undo history, number pad, score cells) is used by
// every game. runScorekeeper() at the end runs the games where a dealer rotates and each round is one
// score per player: Five Crowns, Phase 10, Skyjo and Flip 7.

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  e.append(...children);
  return e;
}
function makeTh(text) { return el('th', { textContent: text }); }
function makeTd(text) { return el('td', { textContent: text }); }

// ── Saved game and undo ─────────────────────────────────────────────────────

function readSaved(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; }
}
function writeSaved(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
}

// Undo steps are saved too, so a game cleared by New Game can come back after a reload.
function undoHistory(key) {
  const steps = readSaved(key) || [];
  return {
    get length() { return steps.length; },
    push(state) {
      steps.push(JSON.stringify(state));
      if (steps.length > 40) steps.shift();
      writeSaved(key, steps);
    },
    pop() {
      const step = JSON.parse(steps.pop());
      writeSaved(key, steps);
      return step;
    },
  };
}

// ── Number pad ──────────────────────────────────────────────────────────────
// Phone number keyboards have no Enter or minus key, so touch screens get this pad.
// Score cells are buttons there, so the phone keyboard never opens.
// A pad target is { key, label, value, onInput, onEnter, onClose }, and its cell has data-pad="key".

const TOUCH = matchMedia('(pointer: coarse)').matches;
const padEl = el('div', { id: 'pad', hidden: true, role: 'group', ariaLabel: 'Number pad' });
let pad = null;

function buildPad(negative) {
  const keys = negative
    ? ['1', '2', '3', 'Backspace', '4', '5', '6', '-', '7', '8', '9', 'Enter', '0']
    : ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'Backspace', '0', 'Enter'];
  const text = { Backspace: '⌫', '-': '+/−' };
  const label = { Backspace: 'Delete', '-': 'Plus or minus' };
  const grid = el('div', { className: negative ? 'pad-keys negative' : 'pad-keys' });
  keys.forEach(key => {
    const btn = el('button', { type: 'button', textContent: text[key] ?? key });
    if (label[key]) btn.setAttribute('aria-label', label[key]);
    if (key === 'Enter') {
      // On click, not press: Enter can close the pad, and the tap must not land on what is under it.
      btn.className = 'primary';
      btn.onclick = () => pressPad(key);
    } else {
      btn.onpointerdown = () => pressPad(key);
      btn.onclick = e => { if (e.detail === 0) pressPad(key); };
    }
    grid.appendChild(btn);
  });
  const label2 = el('span', { className: 'pad-label' });
  label2.setAttribute('aria-live', 'polite');
  padEl.append(el('div', { className: 'pad-head' }, label2,
    el('button', { type: 'button', className: 'pad-close', textContent: 'Close', onclick: closePad })), grid);
  document.body.appendChild(padEl);

  // Capture phase, so an edited score is saved before the tapped button acts.
  document.addEventListener('click', e => {
    if (pad && !e.target.closest('#pad, [data-pad]')) closePad();
  }, true);
  document.addEventListener('keydown', e => {
    if (!pad || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Escape') closePad();
    else if (/^\d$/.test(e.key) || e.key === 'Backspace' || (negative && e.key === '-')) pressPad(e.key);
    else if (e.key === 'Enter' && !padEl.contains(document.activeElement)) pressPad('Enter');
    else return;
    e.preventDefault();
  });
}

function padCell(key) { return document.querySelector(`[data-pad="${key}"]`); }
function paintPad() {
  document.querySelectorAll('.pad-active').forEach(c => c.classList.remove('pad-active', 'pad-fresh'));
  if (!pad) return;
  const cell = padCell(pad.key);
  paintCell(cell, pad.value);
  cell.classList.add('pad-active');
  cell.classList.toggle('pad-fresh', pad.fresh && pad.value !== '');
  padEl.querySelector('.pad-label').textContent = pad.value === '' ? pad.label : `${pad.label}: ${pad.value}`;
}
function paintCell(cell, value) {
  const shown = el('span', { textContent: value === '' ? '0' : value });
  if (value === '') shown.setAttribute('aria-hidden', 'true'); // only a hint, not a score
  cell.replaceChildren(shown);
  cell.classList.toggle('empty', value === '');
  cell.value = value;
  cell.setAttribute('aria-label', `${cell.dataset.label}: ${value === '' ? 'empty' : value}`);
}
function openPad(target) {
  if (pad?.key === target.key) return;
  const prev = pad;
  pad = null;
  prev?.onClose?.(prev.value);
  // fresh: the first digit replaces the old score, like typing over selected text
  pad = { ...target, value: String(target.value), fresh: true };
  padEl.hidden = false;
  document.body.style.setProperty('--pad-height', `${padEl.offsetHeight}px`);
  document.body.style.paddingBottom = `${padEl.offsetHeight}px`;
  paintPad();
  padCell(pad.key).scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
function closePad() {
  const prev = pad;
  pad = null;
  padEl.hidden = true;
  document.body.style.paddingBottom = '';
  paintPad();
  prev?.onClose?.(prev.value);
}
function pressPad(key) {
  if (!pad) return;
  if (key === 'Enter') { pad.onEnter(); return; }
  let next;
  if (key === '-') next = pad.value.startsWith('-') ? pad.value.slice(1) : `-${pad.value}`;
  else {
    const old = pad.fresh ? '' : pad.value;
    next = key === 'Backspace' ? old.slice(0, -1) : (old + key).replace(/^(-?)0+(?=\d)/, '$1');
  }
  if (next.replace('-', '').length > 4) return;
  pad.value = next;
  pad.fresh = false;
  pad.onInput?.(next);
  paintPad();
}

// ── Scores ──────────────────────────────────────────────────────────────────

// A typed score as a whole number, or null if nothing usable was typed.
function readScore(text, negative) {
  const n = parseInt(String(text).replace('−', '-'), 10);
  if (isNaN(n)) return null;
  return negative ? n : Math.max(0, n);
}

// Keeps typed text to digits, plus a minus in front where scores can be negative.
function cleanTyped(input, negative) {
  const text = input.value.replace(negative ? /(?!^-)[^0-9]/g : /[^0-9]/g, '');
  if (text !== input.value) input.value = text;
  return text;
}

// A past score: a button that opens the pad on touch screens and turns into a text box elsewhere.
// Leaving it empty or unchanged keeps the old score.
function makeScoreTd({ value, key, label, negative, onSave }) {
  const btn = el('button', { type: 'button', className: 'score-btn' });
  btn.dataset.pad = key;
  btn.dataset.label = label;
  const show = v => {
    btn.textContent = v;
    btn.value = v;
    btn.setAttribute('aria-label', `${label}: ${v}. Edit`);
  };
  const save = text => {
    const n = readScore(text, negative);
    if (n === null || n === value) { show(value); return; }
    value = n;
    show(n);
    onSave(n);
  };
  show(value);
  btn.onclick = () => {
    if (TOUCH) {
      // Saving the score the pad was on can draw the table again and replace this button.
      if (pad && pad.key !== key) closePad();
      if (!btn.isConnected) { padCell(key)?.click(); return; }
      openPad({ key, label, value, onEnter: closePad, onClose: save });
      return;
    }
    const inp = el('input', { type: 'text', className: 'score-edit-input', maxLength: 5, value, inputMode: 'numeric' });
    inp.setAttribute('aria-label', label);
    inp.oninput = () => cleanTyped(inp, negative);
    let done = false;
    const finish = (text, refocus) => {
      if (done) return;
      done = true;
      inp.replaceWith(btn);
      if (text === null) show(value); else save(text);
      if (refocus) padCell(key)?.focus({ preventScroll: true });
    };
    inp.onblur = () => finish(inp.value, false);
    inp.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); finish(inp.value, true); }
      if (e.key === 'Escape') finish(null, true);
    };
    btn.replaceWith(inp);
    inp.focus();
    inp.select();
  };
  return el('td', { className: 'editable-score' }, btn);
}

// The box for a score typed this round. `next` runs on Enter.
function makeEntryCell({ key, label, value, negative, onInput, next }) {
  let cell;
  if (TOUCH) {
    cell = el('button', { type: 'button', className: 'score-cell' });
    cell.dataset.pad = key;
    cell.dataset.label = label;
    paintCell(cell, value);
    cell.onclick = () => openPad({ key, label, value: cell.value, onInput, onEnter: next });
  } else {
    cell = el('input', { type: 'text', placeholder: '0', maxLength: 5, value, inputMode: 'numeric', enterKeyHint: 'next' });
    cell.setAttribute('aria-label', label);
    cell.oninput = () => onInput(cleanTyped(cell, negative));
    cell.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); next(); } };
  }
  return cell;
}
// Turns a second tap on a submit button away, so it can't record an extra empty round.
let lastSubmit = 0;
function isDoubleTap() {
  const now = Date.now(), twice = now - lastSubmit < 700;
  if (!twice) lastSubmit = now;
  return twice;
}

// Puts the keyboard and screen readers at the new round after a button that is gone.
function focusRound() {
  const title = document.querySelector('.round-info h2');
  if (!title) return;
  title.tabIndex = -1;
  title.focus({ preventScroll: true });
}

// Moves on to the next score box, or to the submit button after the last one.
function goToCell(cell, submit) {
  if (cell && TOUCH) { cell.click(); return; }
  if (cell) { cell.focus(); cell.select(); return; }
  if (pad) closePad();
  submit.focus({ preventScroll: true });
  submit.scrollIntoView({ block: 'nearest' });
}

// ── Players ─────────────────────────────────────────────────────────────────

function makeMoveButtons(players, idx, onMove) {
  return [[-1, '↑', 'up'], [1, '↓', 'down']].map(([step, arrow, word]) => {
    const btn = el('button', { type: 'button', textContent: arrow });
    btn.setAttribute('aria-label', `Move ${players[idx]} ${word}`);
    btn.dataset.move = idx;
    btn.disabled = !(idx + step in players);
    btn.onclick = () => {
      onMove(idx, idx + step);
      const [up, down] = document.querySelectorAll(`[data-move="${idx + step}"]`);
      const same = step < 0 ? up : down;
      (same.disabled ? (same === up ? down : up) : same).focus({ preventScroll: true });
    };
    return btn;
  });
}
function makeAddRow(onAdd) {
  const input = el('input', { type: 'text', placeholder: 'Player name', id: 'player-name-input', maxLength: 24, autocomplete: 'off', enterKeyHint: 'done' });
  input.setAttribute('aria-label', 'Player name');
  const add = () => {
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    onAdd(name);
    document.getElementById('player-name-input')?.focus();
  };
  input.onkeydown = e => { if (e.key === 'Enter') add(); };
  return el('div', { className: 'add-row' }, input, el('button', { type: 'button', textContent: 'Add Player', onclick: add }));
}
// onMove is null where players can’t change places. Nobody can be removed once only minPlayers are left.
function makePlayerList(players, onMove, onRemove, minPlayers = 0) {
  const tbody = el('tbody');
  players.forEach((name, i) => {
    const rm = el('button', { type: 'button', textContent: '×', disabled: players.length <= minPlayers, onclick: () => onRemove(i) });
    rm.setAttribute('aria-label', `Remove ${name}`);
    tbody.appendChild(el('tr', {},
      el('td', { className: 'entry-name', textContent: name }),
      el('td', { className: 'row-actions' }, ...(onMove ? makeMoveButtons(players, i, onMove) : []), rm)));
  });
  return el('table', { className: 'entry-table' }, tbody);
}
// Shown in place of the score boxes once a game has started.
function makePlayerEditor(players, onMove, onRemove) {
  const remove = i => {
    onRemove(i);
    document.querySelector('.edit-players-btn')?.focus({ preventScroll: true });
  };
  return el('div', {}, makePlayerList(players, onMove, remove, 2), el('p', { className: 'hint', textContent: players.length > 2
    ? 'Removing a player also removes their scores. Undo brings them back.'
    : 'A game needs at least 2 players.' }));
}
function makeEditPlayersButton(editing, onToggle) {
  return el('button', { type: 'button', className: 'edit-players-btn', textContent: editing ? 'Done' : 'Edit Players',
    onclick: () => { onToggle(); document.querySelector('.edit-players-btn').focus({ preventScroll: true }); } });
}
function showNewestRound() {
  requestAnimationFrame(() => {
    const wrapper = document.querySelector('.table-wrapper');
    if (wrapper) wrapper.scrollLeft = wrapper.scrollWidth;
  });
}

// ── Games with a rotating dealer and one score per player ───────────────────
// game: {
//   storageKey, negative (scores can be below zero), lowWins, winnerMark, overLimit,
//   setupNote, reference() (an element shown above the scores),
//   roundTitle(index), roundHeading(index),
//   isOver(state, totals), manualEnd (has an End Game button),
//   phases (Phase 10: the list of phases, which adds a checkbox per player)
// }
function runScorekeeper(game) {
  const app = document.getElementById('app');
  const btnUndo = document.getElementById('btn-undo');
  const btnEnd = document.getElementById('btn-end');
  const past = undoHistory(`${game.storageKey}-undo`);
  let editingPlayers = false;

  const blankState = () => ({
    phase: 'setup', players: [], firstDealerIndex: 0, rounds: [], draft: [],
    ...(game.phases && { playerPhases: [], draftAdvanced: [] }),
  });
  let state = { ...blankState(), ...readSaved(game.storageKey) };

  function save() {
    writeSaved(game.storageKey, state);
    btnUndo.disabled = past.length === 0;
    if (btnEnd) btnEnd.disabled = state.phase !== 'playing' || state.rounds.length === 0;
  }
  function mutate(fn) { past.push(state); fn(); render(); }
  // Saves without drawing the page again, so the box being typed in stays put.
  function mutateInPlace(fn) { past.push(state); fn(); save(); }

  function dealerFor(ri) { return (state.firstDealerIndex + ri) % state.players.length; }
  function firstDealerFrom(dealer, ri) {
    const n = state.players.length;
    return (((dealer - ri) % n) + n) % n;
  }
  function totals() {
    return state.players.map((_, pi) => state.rounds.reduce((s, r) => s + (r.scores[pi] ?? 0), 0));
  }

  function addPlayer(name) {
    mutate(() => {
      state.players.push(name);
      state.playerPhases?.push(1);
    });
  }
  // Takes a player out, with their scores. If it was their deal, the next player deals.
  function removePlayer(idx) {
    mutate(() => {
      const dealer = dealerFor(state.rounds.length);
      const [name] = state.players.splice(idx, 1);
      state.rounds.forEach(r => {
        r.scores.splice(idx, 1);
        r.advanced?.splice(idx, 1);
        // Rounds they dealt keep their name.
        if (r.dealerIndex === idx) { r.dealerIndex = null; r.dealerName = name; }
        else if (r.dealerIndex > idx) r.dealerIndex--;
      });
      state.draft.splice(idx, 1);
      if (game.phases) {
        state.draftAdvanced.splice(idx, 1);
        state.playerPhases.splice(idx, 1);
      }
      const n = state.players.length;
      state.firstDealerIndex = n ? firstDealerFrom((idx < dealer ? dealer - 1 : dealer) % n, state.rounds.length) : 0;
      // A past score corrected just before this can have ended the game.
      if (state.phase === 'complete' && game.isOver) state.phase = game.isOver(state, totals()) ? 'complete' : 'playing';
    });
  }
  // Moves a player one place. Their scores, typed or submitted, and any dealer turns move with them.
  function movePlayer(from, to) {
    const swap = i => i === from ? to : i === to ? from : i;
    const reorder = list => state.players.map((_, i) => list?.[swap(i)]);
    mutate(() => {
      const dealer = swap(dealerFor(state.rounds.length));
      state.rounds.forEach(r => {
        r.scores = reorder(r.scores);
        r.dealerIndex = swap(r.dealerIndex);
        if (r.advanced) r.advanced = reorder(r.advanced);
      });
      state.draft = reorder(state.draft);
      if (game.phases) {
        state.draftAdvanced = reorder(state.draftAdvanced);
        state.playerPhases = reorder(state.playerPhases);
      }
      state.players = reorder(state.players);
      state.firstDealerIndex = firstDealerFrom(dealer, state.rounds.length);
    });
  }

  const anythingTyped = () => state.draft.some(v => readScore(v ?? '', game.negative) !== null);
  function submitRound() {
    if (isDoubleTap() || !anythingTyped()) return;
    const roundIndex = state.rounds.length;
    const scores = state.players.map((_, i) => readScore(state.draft[i] ?? '', game.negative) ?? 0);
    mutate(() => {
      const round = { roundIndex, dealerIndex: dealerFor(roundIndex), scores };
      if (game.phases) {
        round.advanced = state.players.map((_, i) => !!state.draftAdvanced[i]);
        state.draftAdvanced = [];
      }
      state.rounds.push(round);
      countPhases();
      state.draft = [];
      if (game.isOver?.(state, totals())) state.phase = 'complete';
    });
    focusRound();
  }
  function countPhases() {
    if (game.phases) state.playerPhases = state.players.map((_, i) => 1 + state.rounds.filter(r => r.advanced?.[i]).length);
  }
  function editPhase(ri, pi, done) {
    mutate(() => {
      state.rounds[ri].advanced[pi] = done;
      countPhases();
      state.phase = game.isOver(state, totals()) ? 'complete' : 'playing';
    });
    document.querySelector(`[data-phase="${ri}-${pi}"]`).focus({ preventScroll: true });
  }
  function editScore(ri, pi, value) {
    mutateInPlace(() => { state.rounds[ri].scores[pi] = value; });
    const wasOver = state.phase === 'complete';
    // Correcting a score can end the game, or reopen one that ended by reaching a limit.
    if (game.isOver) state.phase = game.isOver(state, totals()) ? 'complete' : 'playing';
    if (wasOver || state.phase === 'complete') render();
    else paintTotals();
  }
  function undo() {
    if (!past.length) return;
    const now = state;
    state = { ...blankState(), ...past.pop() };
    // Scores typed since then for the same round are kept.
    if (state.phase === now.phase && state.rounds.length === now.rounds.length && state.players.join('\n') === now.players.join('\n')) {
      state.draft = now.draft;
      if (game.phases) state.draftAdvanced = now.draftAdvanced;
    }
    render();
  }

  function makeDealerSelect(selected, label, onPick) {
    const sel = el('select');
    sel.setAttribute('aria-label', label);
    state.players.forEach((name, i) => sel.appendChild(el('option', { value: i, textContent: name })));
    sel.value = selected;
    sel.onchange = () => onPick(+sel.value);
    return sel;
  }

  function renderSetup() {
    const wrap = el('div');
    if (game.setupNote) wrap.appendChild(el('p', { className: 'note', textContent: game.setupNote }));
    if (game.reference) wrap.appendChild(game.reference());
    wrap.append(el('h2', { className: 'section-title', textContent: 'Players' }), makeAddRow(addPlayer));
    if (state.players.length) wrap.appendChild(makePlayerList(state.players, movePlayer, removePlayer));
    if (state.players.length < 2) {
      wrap.appendChild(el('p', { className: 'hint', textContent: 'Add at least 2 players to start.' }));
      return wrap;
    }
    wrap.append(
      el('div', { className: 'dealer-row' }, 'First dealer: ',
        makeDealerSelect(state.firstDealerIndex, 'First dealer', idx => mutate(() => { state.firstDealerIndex = idx; }))),
      el('button', { type: 'button', className: 'primary', textContent: 'Start Game',
        onclick: () => { mutate(() => { state.phase = 'playing'; }); focusRound(); } }));
    return wrap;
  }

  function buildScoreEntry() {
    const ri = state.rounds.length;
    const wrap = el('div');
    wrap.appendChild(el('div', { className: 'round-info' },
      el('h2', { textContent: game.roundTitle?.(ri) ?? `Round ${ri + 1}` }),
      el('div', { className: 'round-dealer' }, 'Dealer:', makeDealerSelect(dealerFor(ri), 'Dealer this round', idx =>
        mutateInPlace(() => { state.firstDealerIndex = firstDealerFrom(idx, ri); })))));

    const editBtn = makeEditPlayersButton(editingPlayers, () => { editingPlayers = !editingPlayers; render(); });
    if (editingPlayers) {
      wrap.append(makePlayerEditor(state.players, movePlayer, removePlayer), el('div', { className: 'submit-row' }, editBtn));
      return wrap;
    }

    const submit = el('button', { type: 'button', className: 'primary', textContent: 'Submit Round', onclick: submitRound, disabled: !anythingTyped() });
    const cells = [];
    const tbody = el('tbody');
    state.players.forEach((name, i) => {
      const cell = makeEntryCell({
        key: `entry-${i}`, label: `Score for ${name}`, value: state.draft[i] ?? '', negative: game.negative,
        onInput: v => { state.draft = state.players.map((_, k) => k === i ? v : state.draft[k] ?? ''); submit.disabled = !anythingTyped(); save(); },
        next: () => goToCell(cells[i + 1], submit),
      });
      cells.push(cell);
      const tr = el('tr', {}, el('td', { className: 'entry-name', textContent: name }));
      if (game.phases) {
        const phase = state.playerPhases[i];
        const box = el('input', { type: 'checkbox', checked: !!state.draftAdvanced[i] });
        box.setAttribute('aria-label', `${name} finished phase ${phase}: ${game.phases[phase - 1] ?? ''}`);
        box.onchange = () => { state.draftAdvanced[i] = box.checked; save(); };
        tr.appendChild(el('td', { className: 'phase-cell' }, el('label', { className: 'phase-check' }, box, `Phase ${phase}`)));
      }
      tr.appendChild(el('td', { className: 'row-actions' }, cell));
      tbody.appendChild(tr);
    });
    wrap.append(el('table', { className: 'entry-table' }, tbody), el('div', { className: 'submit-row' }, editBtn, submit));
    return wrap;
  }

  function paintTotals() {
    const t = totals();
    document.querySelectorAll('.player-total').forEach((td, i) => {
      td.textContent = t[i];
      td.classList.toggle('over-limit', !!game.overLimit && t[i] >= game.overLimit);
    });
  }

  // Players are rows and rounds are columns.
  function buildHistoryTable() {
    const heading = ri => game.roundHeading?.(ri) ?? `R${ri + 1}`;
    const hrow = el('tr', {}, makeTh('Player'));
    if (game.phases) hrow.appendChild(makeTh('Phase'));
    const dealerRow = el('tr', { className: 'dealer-hist' }, el('td', { className: 'player-name', textContent: 'Dealer' }));
    if (game.phases) dealerRow.appendChild(makeTd(''));
    state.rounds.forEach((r, ri) => {
      hrow.appendChild(makeTh(heading(ri)));
      const name = el('span', { textContent: state.players[r.dealerIndex] ?? r.dealerName });
      dealerRow.appendChild(el('td', { className: 'editable-dealer' }, name,
        makeDealerSelect(r.dealerIndex, `Dealer in round ${ri + 1}`, idx => {
          mutateInPlace(() => { state.rounds[ri].dealerIndex = idx; });
          name.textContent = state.players[idx];
        })));
    });
    hrow.appendChild(makeTh('Total'));
    dealerRow.appendChild(makeTd(''));

    const tbody = el('tbody', {}, dealerRow);
    state.players.forEach((name, pi) => {
      const tr = el('tr', {}, el('td', { className: 'player-name', textContent: name }));
      if (game.phases) tr.appendChild(el('td', { className: 'player-phase', textContent: state.playerPhases[pi] > game.phases.length ? '✓' : state.playerPhases[pi] }));
      state.rounds.forEach((r, ri) => {
        const td = makeScoreTd({
          value: r.scores[pi], key: `past-${ri}-${pi}`, label: `${name}, round ${ri + 1}`,
          negative: game.negative, onSave: v => editScore(ri, pi, v),
        });
        if (r.advanced) {
          const done = !!r.advanced[pi];
          const mark = el('button', { type: 'button', className: 'advanced-mark', textContent: done ? '✓' : '○', onclick: () => editPhase(ri, pi, !done) });
          mark.dataset.phase = `${ri}-${pi}`;
          mark.setAttribute('aria-label', `${name} finished a phase in round ${ri + 1}`);
          mark.setAttribute('aria-pressed', done);
          td.appendChild(mark);
        }
        tr.appendChild(td);
      });
      tr.appendChild(el('td', { className: 'player-total' }));
      tbody.appendChild(tr);
    });
    return el('div', { className: 'table-wrapper' }, el('table', { className: 'score-history' }, el('thead', {}, hrow), tbody));
  }

  function buildWinner() {
    const t = totals();
    let running = state.players.map((_, i) => i);
    if (game.phases) running = running.filter(i => state.playerPhases[i] > game.phases.length);
    const best = (game.lowWins ? Math.min : Math.max)(...running.map(i => t[i]));
    const names = running.filter(i => t[i] === best).map(i => state.players[i]);
    return el('h2', { className: 'winner', role: 'status',
      textContent: `${game.winnerMark ?? ''}${names.length === 1 ? 'Winner' : 'Tie'}: ${names.join(' & ')}, ${best} pts` });
  }

  function render() {
    const wrap = el('div');
    if (state.phase === 'setup') wrap.appendChild(renderSetup());
    else {
      if (state.phase === 'complete') wrap.appendChild(buildWinner());
      else {
        if (game.reference) wrap.appendChild(game.reference());
        wrap.appendChild(buildScoreEntry());
      }
      if (state.rounds.length) wrap.append(el('h2', { className: 'section-title', textContent: 'Scores' }), buildHistoryTable());
    }
    app.replaceChildren(wrap);
    paintTotals();
    save();
    showNewestRound();
  }

  buildPad(game.negative);
  document.getElementById('btn-new').onclick = () => {
    if (state.phase === 'setup' && !state.players.length) return;
    editingPlayers = false;
    mutate(() => { state = blankState(); });
  };
  btnUndo.onclick = undo;
  if (btnEnd) btnEnd.onclick = () => mutate(() => { state.phase = 'complete'; });
  render();
}
