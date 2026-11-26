// Ataque Coordenado — sincroniza o horário de impacto entre aliados.
// Só COORDENA: mostra a cada jogador quando deve enviar e avisa na hora.
// O clique em "Atacar" é sempre do jogador; o módulo nunca envia ataques.
IO.register({
  id: 'ataque-coordenado',
  init(IO) {
    const { esc, sleep } = IO.utils;
    const SERVER_URL = 'https://contra-ataque-io.onrender.com';
    const TAB_TITLE = 'Coordenar ataque com a aliança';
    const STATE_KEY = 'io_ac_state';

    if (typeof window.io !== 'function') {
      console.warn('[Ataque Coordenado] socket.io não carregou; módulo desativado.');
      return;
    }

    // ---------- identidade (jogador, aliança, reino) ----------
    const me = { player: window.playerName || '?', allianceId: null, realm: null };
    async function loadIdentity() {
      try {
        const x = await IO.game.xajaxRaw('allianceTabs', ['N97', 'Bfalse', 'N1']);
        const a = x.match(/report-abuse-ally-(\d+)/);
        const r = x.match(/snaps_web\/r(\d+)\//);
        me.allianceId = a ? a[1] : null;
        me.realm = r ? r[1] : null;
      } catch (e) { /* sem aliança ou erro de rede */ }
    }

    // ---------- sincronização de relógio com o servidor ----------
    const clock = {
      offset: 0, accuracy: Infinity,
      now() { return Date.now() + this.offset; },
      one(socket) {
        return new Promise((resolve) => {
          const t0 = Date.now();
          const t = setTimeout(() => resolve(null), 5000);
          socket.emit('time_sync_request', { t0 });
          socket.once('time_sync_response', (d) => {
            clearTimeout(t);
            const t3 = Date.now();
            resolve({ rtt: (t3 - d.t0) - (d.t2 - d.t1), offset: ((d.t1 - d.t0) + (d.t2 - t3)) / 2 });
          });
        });
      },
      async calibrate(socket, rounds = 5) {
        const s = [];
        for (let i = 0; i < rounds; i++) { const r = await this.one(socket); if (r) s.push(r); await sleep(200); }
        if (!s.length) return;
        s.sort((a, b) => a.rtt - b.rtt);
        const best = s.slice(0, Math.max(1, Math.ceil(s.length * 0.6)));
        this.offset = best.reduce((t, x) => t + x.offset, 0) / best.length;
        this.accuracy = Math.max(...best.map((x) => x.rtt)) / 2;
      },
    };

    // ---------- leitura da tela de ataque (só leitura) ----------
    const screen = {
      open: () => !!document.getElementById('sendAttackForm'),
      targetId: () => { const e = document.getElementById('checkMe'); return e ? String(e.value) : null; },
      targetName: () => { const e = document.getElementById('inpime'); return e ? e.value : null; },
      travelMs() {
        for (const td of document.querySelectorAll('td.info-head')) {
          if (!/Tempo de ida/i.test(td.textContent)) continue;
          const m = td.nextElementSibling && td.nextElementSibling.textContent.match(/(\d+):(\d+):(\d+)/);
          if (m) return ((+m[1]) * 3600 + (+m[2]) * 60 + (+m[3])) * 1000;
        }
        return null;
      },
      hasTroops() {
        return [...document.querySelectorAll('#sendAttackForm input[name^="M_"]')].some((e) => parseInt(e.value, 10) > 0);
      },
      province() { const a = document.querySelector('#cycle-provinces .province-name, #province-name'); return a ? a.textContent.trim() : ''; },
    };

    // ---------- estado ----------
    const st = {
      socket: null, connected: false, allianceSupport: false,
      op: null,            // { roomId, targetId, targetName, impactTime, memberCount, creator }
      participants: {},    // player -> { player, province, travelMs, sendAt, sent, updated }
      allianceOps: [],     // operações abertas da aliança
      allianceOnline: [],  // jogadores da aliança com o módulo ativo
      sent: false, alerted: {},
    };
    const save = () => { try { localStorage.setItem(STATE_KEY, JSON.stringify(st.op ? { roomId: st.op.roomId, impactTime: st.op.impactTime } : {})); } catch (e) { /* ignorado */ } };
    const saved = () => { try { return JSON.parse(localStorage.getItem(STATE_KEY) || '{}'); } catch (e) { return {}; } };

    // ---------- servidor ----------
    function connect() {
      const s = window.io(SERVER_URL, { transports: ['polling', 'websocket'], reconnection: true, reconnectionDelay: 2000 });
      st.socket = s;
      s.on('connect', async () => {
        st.connected = true;
        await clock.calibrate(s, 5);
        await loadIdentity();
        if (me.allianceId) s.emit('alliance_hello', { allianceId: me.allianceId, realm: me.realm, player: me.player });
        const prev = saved();
        if (prev.roomId && prev.impactTime > clock.now()) s.emit('join_operation', { roomId: prev.roomId });
        render();
      });
      s.on('disconnect', () => { st.connected = false; render(); });
      setInterval(() => { if (st.connected) clock.calibrate(s, 3); }, 120000);

      // protocolo original
      s.on('operation_created', (d) => enterOp(d));
      s.on('operation_joined', (d) => enterOp(d));
      s.on('member_joined', (d) => { if (st.op) { st.op.memberCount = d.memberCount; render(); } });
      s.on('member_left', (d) => {
        if (!st.op) return;
        st.op.memberCount = d.memberCount;
        if (d.player) delete st.participants[d.player];
        render();
      });
      s.on('impact_updated', (d) => {
        if (!st.op || d.roomId !== st.op.roomId) return;
        st.op.impactTime = d.impactTime; st.op.impactLocked = true; st.alerted = {};
        if (d.departAt) st.op.departAt = d.departAt;
        if (d.creatorTravelMs) st.op.creatorTravelMs = d.creatorTravelMs;
        if (d.by !== me.player) toast(`${d.by || 'O criador'} enviou o 1º ataque: batida fixada às ${gameTime(d.impactTime)}. A sua hora de envio foi recalculada.`);
        lastReport = ''; report(); render();
      });
      s.on('operation_closed', (d) => {
        if (!st.op || d.roomId !== st.op.roomId) return;
        dropOp();
        toast(d.message || 'A operação foi encerrada.');
      });
      s.on('operation_expired', () => { leaveOp(); toast('A operação expirou no servidor.'); });
      s.on('error_message', (e) => toast(`Servidor: ${e.message}`, true));

      // extensão de aliança (ver docs/servidor-ataque-coordenado.md)
      s.on('alliance_state', (d) => {
        st.allianceSupport = true;
        st.allianceOps = d.operations || [];
        st.allianceOnline = d.online || [];
        render();
      });
      s.on('participant_update', (p) => {
        if (!st.op || p.roomId !== st.op.roomId) return;
        st.participants[p.player] = { ...p, updated: Date.now() };
        render();
      });
      s.on('participants', (d) => {
        if (!st.op || d.roomId !== st.op.roomId) return;
        st.participants = {};
        (d.list || []).forEach((p) => { st.participants[p.player] = p; });
        render();
      });
    }

    function enterOp(d) {
      st.op = d; st.sent = false; st.hit = null; st.alerted = {};
      if (!d.creator) st.op.creator = null;
      save();
      report();
      render();
    }

    // limpa a operação só deste lado (sem avisar o servidor)
    function dropOp() { st.op = null; st.participants = {}; st.sent = false; st.hit = null; save(); render(); }

    function leaveOp(ask) {
      if (ask && st.op && st.op.creator === me.player
        && !window.confirm('Você criou esta operação. Ao sair, ela é encerrada para todos os participantes. Continuar?')) return;
      if (st.op && st.socket) st.socket.emit('leave_operation', { roomId: st.op.roomId, player: me.player });
      dropOp();
    }

    function createOp() {
      if (!screen.open() || !screen.targetId()) return toast('Abra a tela de ataque do alvo primeiro (Centro de Comando › Atacar).', true);
      const val = (panelEl() && panelEl().querySelector('[data-ac=impact]') || {}).value || '';
      const travel = screen.travelMs();
      const plus = /^\s*\+/.test(val);
      if (plus && (!screen.hasTroops() || !travel)) return toast('Para usar +minutos, selecione primeiro as tropas: o tempo de ida delas entra no cálculo da batida.', true);
      const impactTime = parseImpact(val, travel);
      if (!impactTime) return toast('Indique a hora da batida (HH:MM:SS do jogo) ou "+minutos" até o seu ataque sair.', true);
      if (impactTime <= clock.now() + 60000) return toast('O impacto tem de ser pelo menos 1 minuto no futuro.', true);
      st.socket.emit('create_operation', {
        targetId: screen.targetId(), targetName: screen.targetName(), impactTime, attackType: 0,
        allianceId: me.allianceId, realm: me.realm, creator: me.player,
        // saída do ataque do criador: serve de referência para quem tem o mesmo tempo de ida
        departAt: travel ? impactTime - travel : null, creatorTravelMs: travel || null,
      });
    }

    // "21:45:00" = hora da batida (relógio do jogo)
    // "+15" = o ataque de quem cria sai daqui a 15 min; batida = saída + tempo de ida
    function parseImpact(v, travelMs) {
      v = String(v).trim();
      const plus = v.match(/^\+\s*(\d+(?:[.,]\d+)?)$/);
      if (plus) return Math.round(clock.now() + parseFloat(plus[1].replace(',', '.')) * 60000 + (travelMs || 0));
      const m = v.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
      if (!m) return null;
      // o relógio do jogo pode estar noutro fuso: calcula pela diferença face ao relógio do jogo
      const gc = IO.game.gameClock();
      const base = clock.now();
      const target = (+m[1]) * 3600 + (+m[2]) * 60 + (+(m[3] || 0));
      let nowSec;
      if (gc) { const g = gc.split(':').map(Number); nowSec = g[0] * 3600 + g[1] * 60 + g[2]; } else { const d = new Date(base); nowSec = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds(); }
      let diff = target - nowSec;
      if (diff <= 0) diff += 86400;
      return base + diff * 1000;
    }

    // Envia ao servidor o estado deste jogador na operação (tempo de marcha, hora de envio).
    let lastReport = '';
    function report() {
      if (!st.op || !st.socket) return;
      const travelMs = screen.open() && screen.targetId() === String(st.op.targetId) ? screen.travelMs() : null;
      const p = {
        roomId: st.op.roomId, player: me.player, province: screen.province(), travelMs,
        sendAt: travelMs ? st.op.impactTime - travelMs : null, sent: st.sent,
        arrivalAt: st.hit ? st.hit.arrivalAt : null, ...(st.hit && !travelMs ? { travelMs: st.hit.travelMs } : {}),
      };
      const sig = JSON.stringify(p);
      if (sig === lastReport) return;
      lastReport = sig;
      st.participants[me.player] = { ...p, updated: Date.now() };
      st.socket.emit('participant_update', p);
    }

    // Ao clicar no botão do jogo, marca como enviado (só observa o clique do jogador).
    document.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('.actions button[name="move"]');
      if (!b || !st.op || screen.targetId() !== String(st.op.targetId)) return;
      const tr = screen.travelMs();
      const clickedAt = clock.now();
      watchConfirmation(clickedAt, tr);
    }, true);

    // O jogo fecha o Centro de Comando e abre "As minhas missões" com
    // "A ordem de ataque foi aceite" e "vai chegar ao inimigo em HH:MM:SS".
    // Só marca como enviado quando essa confirmação aparece; a batida vem dela
    // (já inclui o coeficiente de velocidade), com o tempo de ida como recurso.
    function watchConfirmation(clickedAt, travelMs) {
      const t0 = Date.now();
      const read = () => [...document.querySelectorAll('.messageboxClass')].map((b) => b.textContent).join(' ').replace(/\s+/g, ' ');
      const before = read(); // uma janela de missões antiga não pode contar como confirmação nova
      const iv = setInterval(() => {
        const txt = read();
        const ok = txt !== before && /ordem de ataque foi aceit/i.test(txt);
        if (ok || Date.now() - t0 > 20000) {
          clearInterval(iv);
          if (!ok) { toast('Não vi a confirmação do jogo; o ataque não foi marcado como enviado.', true); return; }
          const m = txt.match(/chegar ao inimigo em\s*(?:(\d+)\s*Dias?\s*)?(\d+):(\d{2}):(\d{2})/i);
          const dur = m ? ((+(m[1] || 0)) * 86400 + (+m[2]) * 3600 + (+m[3]) * 60 + (+m[4])) * 1000 : travelMs;
          st.sent = true;
          st.hit = dur ? { travelMs: dur, sentAt: clickedAt, arrivalAt: clickedAt + dur } : st.hit;
          // criador: o 1º ataque confirmado passa a ser o impacto da operação para todos
          if (st.hit && st.op.creator === me.player && !st.op.impactLocked) {
            st.socket.emit('set_impact', { roomId: st.op.roomId, impactTime: st.hit.arrivalAt, departAt: st.hit.sentAt, travelMs: st.hit.travelMs });
          }
          report(); render();
          toast(st.hit ? `Ataque registado: batida às ${gameTime(st.hit.arrivalAt)}.` : 'Ataque registado.');
          reopenAttackTab();
        }
      }, 300);
    }

    // Depois do envio o jogo fecha o Centro de Comando; reabre-o na aba Atacar
    // (só abre a tela, não envia nada) para a seção voltar a mostrar a operação.
    function reopenAttackTab() {
      try { window.do_action(7); } catch (e) { return; }
      const t0 = Date.now();
      const iv = setInterval(() => {
        const a = [...document.querySelectorAll('ul.tabstrip a')].find((x) => /viewOperationCenter\(\d+,\{'tab':2\}\)/.test(x.getAttribute('onclick') || ''));
        if (a) { clearInterval(iv); if (!document.getElementById('sendAttackForm')) a.click(); }
        else if (Date.now() - t0 > 10000) clearInterval(iv);
      }, 300);
    }

    // ---------- avisos ----------
    let audio = null;
    function beep(freq, ms) {
      try {
        audio = audio || new (window.AudioContext || window.webkitAudioContext)();
        const o = audio.createOscillator(); const g = audio.createGain();
        o.frequency.value = freq; o.connect(g); g.connect(audio.destination);
        g.gain.setValueAtTime(0.15, audio.currentTime);
        o.start(); o.stop(audio.currentTime + ms / 1000);
      } catch (e) { /* sem áudio */ }
    }

    function toast(msg, err) {
      const el = document.getElementById('io-ac-toast') || Object.assign(document.createElement('div'), { id: 'io-ac-toast' });
      el.textContent = msg; el.className = err ? 'err' : '';
      document.body.appendChild(el);
      clearTimeout(toast.t); el.style.display = 'block';
      toast.t = setTimeout(() => { el.style.display = 'none'; }, 5000);
    }

    // ---------- formato ----------
    const hms = (ms) => {
      const neg = ms < 0; ms = Math.abs(ms);
      const s = Math.floor(ms / 1000);
      const out = `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
      return (neg ? '-' : '') + out;
    };
    // hora "do jogo" correspondente a um instante do servidor de sincronização
    function gameTime(t) {
      const gc = IO.game.gameClock();
      if (!gc) return new Date(t).toLocaleTimeString('pt-BR');
      const g = gc.split(':').map(Number);
      const sec = ((g[0] * 3600 + g[1] * 60 + g[2]) + Math.round((t - clock.now()) / 1000)) % 86400;
      const s = (sec + 86400) % 86400;
      return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    }

    // ---------- UI: aba no Centro de Comando ----------
    IO.ui.injectStyles('io-ac-css', `
      .io-ac-section { margin: 6px 0; padding: 6px 10px; border: 1px solid rgba(120,90,40,.5); border-radius: 4px; background: rgba(255,250,235,.6); }
      .io-ac-toggle { cursor: pointer; font-weight: bold; }
      .io-ac { padding: 6px 0 0; font-size: 12px; }
      .io-ac-me { margin: 6px 0; padding: 6px 10px; background: rgba(20,18,14,.9); color: #f3e7c9; border-radius: 4px; }
      .io-ac-me.now { box-shadow: 0 0 10px #ff5252; }
      .io-ac-me .big { color: #ffd27a; } .io-ac-me ul { list-style: none; margin: 4px 0 0; padding: 0; }
      .io-ac-me li.ok { color: #7ee08a; } .io-ac-me li.bad { color: #ff8a80; }
      .io-ac h3 { margin: 8px 0 6px; font-size: 13px; }
      .io-ac table { width: 100%; border-collapse: collapse; margin: 4px 0 8px; }
      .io-ac th, .io-ac td { padding: 3px 6px; border-bottom: 1px solid rgba(0,0,0,.15); text-align: left; }
      .io-ac .big { font: bold 22px monospace; }
      .io-ac .ok { color: #1b7d2b; font-weight: bold; } .io-ac .bad { color: #b3261e; }
      .io-ac input { padding: 2px 4px; }
      .io-ac .muted { color: #666; }
      #io-ac-hud { position: fixed; right: 20px; top: 90px; z-index: 99999; background: rgba(20,18,14,.93); color: #f3e7c9;
        border: 1px solid #b08a3e; border-radius: 6px; padding: 8px 12px; font: 12px sans-serif; min-width: 210px; }
      #io-ac-hud.now { border-color: #ff5252; box-shadow: 0 0 12px #ff5252; }
      #io-ac-hud .big { font: bold 24px monospace; color: #ffd27a; }
      #io-ac-hud ul { list-style: none; margin: 4px 0 0; padding: 0; }
      #io-ac-hud li.ok { color: #7ee08a; } #io-ac-hud li.bad { color: #ff8a80; }
      #io-ac-toast { position: fixed; left: 50%; top: 70px; transform: translateX(-50%); z-index: 100000; display: none;
        background: #2e5c2e; color: #fff; padding: 8px 14px; border-radius: 4px; font: 13px sans-serif; }
      #io-ac-toast.err { background: #8b1e1e; }
    `);

    const panelEl = () => document.querySelector('.io-ac[data-ac-panel]');

    // Seção recolhível dentro da aba Atacar do Centro de Comando.
    const OPEN_KEY = 'io_ac_open';
    const isOpen = () => { try { return localStorage.getItem(OPEN_KEY) === '1'; } catch (e) { return false; } };
    function placeSection() {
      const form = document.getElementById('sendAttackForm');
      const wrap = form && (form.closest('.attack-army-wrapper') || form.parentElement);
      if (!wrap || wrap.querySelector('.io-ac-section')) return;
      const sec = document.createElement('div');
      sec.className = 'io-ac-section';
      sec.innerHTML = `<label class="io-ac-toggle"><input type="checkbox" ${isOpen() || st.op ? 'checked' : ''}> ⚔ ${TAB_TITLE} <b data-ac-title></b></label>
        <div class="io-ac" data-ac-panel style="display:${isOpen() || st.op ? 'block' : 'none'}"></div>`;
      const cb = sec.querySelector('input');
      cb.addEventListener('change', () => {
        try { localStorage.setItem(OPEN_KEY, cb.checked ? '1' : '0'); } catch (e) { /* ignorado */ }
        sec.querySelector('[data-ac-panel]').style.display = cb.checked ? 'block' : 'none';
        render();
      });
      wrap.insertBefore(sec, form);
      render();
    }
    const panelVisible = () => { const p = panelEl(); return !!p && p.style.display !== 'none' && p.isConnected; };

    function conditions() {
      const op = st.op;
      const travel = screen.travelMs();
      return {
        screen: screen.open(),
        target: !!op && screen.targetId() === String(op.targetId),
        troops: screen.hasTroops(),
        time: !!op && !!travel && clock.now() + travel <= op.impactTime,
      };
    }

    function renderPanel() {
      const el = panelEl();
      if (!el) return;
      const keepImpact = (el.querySelector('[data-ac=impact]') || {}).value || '+10';
      const keepCode = (el.querySelector('[data-ac=code]') || {}).value || '';
      const conn = st.connected
        ? `<span class="ok">Conectado</span> <span class="muted">(relógio ±${Math.round(clock.accuracy)} ms)</span>`
        : '<span class="bad">A ligar ao servidor…</span>';
      let html = `<div class="muted">Servidor: ${conn}${me.allianceId ? ` · aliança ${esc(me.allianceId)}` : ''}</div>`;
      html += `<p class="muted">O módulo só coordena: cada jogador envia o próprio ataque. Quando chegar a sua hora, aparece o aviso e toca um som.</p>`;

      if (st.op) {
        const op = st.op;
        const left = op.impactTime - clock.now();
        html += `<div data-ac-me class="io-ac-me"></div>
          <h3>Operação ${esc(op.roomId)}</h3>
          <table><tr><th>Alvo</th><td>${esc(op.targetName || '')} (${esc(op.targetId)})</td></tr>
          <tr><th>Impacto (hora do jogo)</th><td>${gameTime(op.impactTime)} ${op.impactLocked ? `<span class="ok">batida do 1º ataque de ${esc(op.creator || 'criador')}</span>` : '<span class="muted">previsto; fica fixo quando o criador enviar</span>'}</td></tr>
          ${op.departAt ? `<tr><th>Saída do ataque de ${esc(op.creator || 'criador')}</th><td><b>${gameTime(op.departAt)}</b>${op.creatorTravelMs ? ` · tempo de ida ${hms(op.creatorTravelMs)}` : ''}
            <span class="muted">${op.impactLocked ? '(enviado)' : '(previsto)'} · quem tem o mesmo tempo de ida envia junto</span></td></tr>` : ''}
          ${op.departAt && !op.impactLocked && op.departAt > clock.now()
            ? `<tr><th>Falta para sair o 1º ataque</th><td class="big">${hms(op.departAt - clock.now())}</td></tr>
               <tr><th>Falta para o impacto</th><td>${hms(left)}</td></tr>`
            : `<tr><th>Falta para o impacto</th><td class="big">${hms(left)}</td></tr>`}
          <tr><th>Membros na sala</th><td>${op.memberCount || 1}</td></tr></table>
          <h3>Participantes</h3>
          <table><tr><th>Jogador</th><th>Província</th><th>Marcha</th><th>Enviar às</th><th>Batida</th><th>Estado</th></tr>
          ${Object.values(st.participants).map((p) => `<tr><td>${esc(p.player)}</td><td>${esc(p.province || '')}</td>
            <td>${p.travelMs ? hms(p.travelMs) : '<span class="muted">—</span>'}</td>
            <td>${p.sendAt ? gameTime(p.sendAt) : '<span class="muted">abra a tela de ataque</span>'}</td>
            <td>${p.arrivalAt ? `<b>${gameTime(p.arrivalAt)}</b> <span class="muted">(${p.arrivalAt - st.op.impactTime >= 0 ? '+' : '-'}${hms(Math.abs(p.arrivalAt - st.op.impactTime))})</span>` : '<span class="muted">—</span>'}</td>
            <td>${p.sent ? '<span class="ok">enviado</span>' : (p.sendAt && p.sendAt < clock.now() ? '<span class="bad">atrasado</span>' : 'à espera')}</td></tr>`).join('')
            || '<tr><td colspan="6" class="muted">Sem dados ainda.</td></tr>'}
          </table>
          ${st.allianceSupport ? '' : '<p class="muted">A lista completa de participantes depende da extensão de aliança no servidor.</p>'}
          <button type="button" data-ac="leave">Sair da operação</button>`;
      } else {
        html += `<h3>Nova operação</h3>
          <p>Escolha o alvo nesta tela e defina o horário de impacto:</p>
          <p><input data-ac="impact" value="${esc(keepImpact)}" size="10"> <span class="muted">hora da batida (HH:MM:SS do jogo) ou +minutos até o seu ataque sair (ex.: +15)</span>
          <button type="button" data-ac="create">Criar operação</button></p>
          <h3>Entrar por código</h3>
          <p><input data-ac="code" value="${esc(keepCode)}" placeholder="OP-XXXXXX" size="12"> <button type="button" data-ac="join">Entrar</button></p>`;
      }

      if (me.allianceId) {
        html += '<h3>Aliança</h3>';
        if (!st.allianceSupport) {
          html += '<p class="muted">O servidor ainda não tem a extensão de aliança, por isso as operações têm de ser partilhadas por código.</p>';
        } else {
          html += `<p>Com o módulo ativo agora: ${st.allianceOnline.map((p) => esc(p.player || p)).join(', ') || '<span class="muted">ninguém</span>'}</p>
            <table><tr><th>Operação</th><th>Alvo</th><th>Impacto</th><th>Criada por</th><th>Membros</th><th></th></tr>
            ${st.allianceOps.map((o) => `<tr><td>${esc(o.roomId)}</td><td>${esc(o.targetName || o.targetId)}</td><td>${gameTime(o.impactTime)}</td>
              <td>${esc(o.creator || '')}</td><td>${o.memberCount || 1}</td>
              <td>${st.op && st.op.roomId === o.roomId ? '<span class="ok">nesta</span>' : `<button type="button" data-ac-go="${esc(o.roomId)}">Vou junto</button>`}</td></tr>`).join('')
              || '<tr><td colspan="6" class="muted">Nenhuma operação aberta.</td></tr>'}</table>`;
        }
      }
      // só reescreve se mudou; a área da contagem é preservada para não piscar
      if (el._acHtml === html) return;
      const keepMe = el.querySelector("[data-ac-me]");
      el._acHtml = html;
      el.innerHTML = html;
      const newMe = el.querySelector("[data-ac-me]");
      if (keepMe && newMe) newMe.replaceWith(keepMe); else if (newMe) renderHud();
    }

    function renderHud() {
      let hud = document.getElementById('io-ac-hud');
      if (!st.op) { if (hud) hud.remove(); return; }
      // Com a seção aberta na aba Atacar, o estado aparece dentro dela; fora dela, num painel flutuante.
      const inline = panelVisible() && panelEl().querySelector('[data-ac-me]');
      // sem painel flutuante: o estado só aparece dentro da seção da aba Atacar
      if (hud) hud.remove();
      if (!inline) return;
      hud = inline;
      const c = conditions();
      const travel = c.target ? screen.travelMs() : null;
      const sendAt = travel ? st.op.impactTime - travel : null;
      const left = sendAt ? sendAt - clock.now() : null;
      hud.classList.toggle('now', left != null && left <= 0 && left > -10000 && !st.sent);
      const li = (ok, t) => `<li class="${ok ? 'ok' : 'bad'}">${ok ? '✔' : '✘'} ${t}</li>`;
      hud.innerHTML = `<b>⚔ ${esc(st.op.roomId)}</b> · ${esc(st.op.targetName || st.op.targetId)}<br>
        ${st.sent ? `<span style="color:#7ee08a">Ataque enviado ✔</span>${st.hit ? `<br>Batida às <b>${gameTime(st.hit.arrivalAt)}</b> <span class="muted">(${st.hit.arrivalAt - st.op.impactTime >= 0 ? '+' : '-'}${hms(Math.abs(st.hit.arrivalAt - st.op.impactTime))} do impacto)</span>` : ''}
            <br><button type="button" data-ac="again">Enviar outro ataque</button>`
          : left == null ? '<span class="muted">Abra a tela de ataque do alvo para ver a sua hora de envio.</span>'
          : `${st.op.creatorTravelMs && Math.abs(travel - st.op.creatorTravelMs) <= 1000 && st.op.creator !== me.player ? `<span style="color:#7ee08a">Mesmo tempo de ida de ${esc(st.op.creator)}: envie junto com ele.</span><br>` : ''}Envie às <b>${gameTime(sendAt)}</b><div class="big">${left > 0 ? hms(left) : 'ENVIE AGORA'}</div>`}
        ${st.sent ? '' : `<ul>${li(c.screen, 'Tela de ataque aberta')}${li(c.target, 'Alvo correto')}${li(c.troops, 'Tropas selecionadas')}${li(c.time, 'Ainda dá tempo')}</ul>`}`;

      // avisos sonoros a 30 s, 10 s e na hora (apenas avisam; não clicam em nada)
      if (left != null && !st.sent) {
        [[30000, 660, 150], [10000, 880, 200], [0, 1200, 600]].forEach(([at, f, ms]) => {
          if (left <= at && left > at - 2000 && !st.alerted[at]) { st.alerted[at] = true; beep(f, ms); }
        });
      }
    }

    function render() {
      document.querySelectorAll('[data-ac-title]').forEach((t) => { t.textContent = st.op ? `(${st.op.roomId})` : ''; });
      renderPanel(); renderHud();
    }

    document.addEventListener('click', (e) => {
      const t = e.target;
      if (!t.closest || !t.closest('.io-ac, #io-ac-hud')) return;
      const act = t.getAttribute('data-ac');
      if (act === 'create') createOp();
      else if (act === 'join') { const v = (panelEl().querySelector('[data-ac=code]').value || '').trim().toUpperCase(); if (v) st.socket.emit('join_operation', { roomId: v }); }
      else if (act === 'leave') leaveOp(true);
      else if (act === 'again') { st.sent = false; st.alerted = {}; report(); render(); }
      const go = t.getAttribute('data-ac-go');
      if (go) { if (st.op && st.op.roomId !== go) { const was = st.op; leaveOp(true); if (st.op === was) return; } st.socket.emit('join_operation', { roomId: go }); }
    });

    // ---------- ciclo ----------
    let tick = 0;
    setInterval(() => {
      placeSection();
      if (st.op && st.op.impactTime < clock.now() - 3000) dropOp(); // o servidor encerra no impacto
      renderHud();
      if (++tick % 4 === 0) { report(); { const a = document.activeElement; if (!(a && a.tagName === 'INPUT' && a.closest('.io-ac'))) renderPanel(); } }
    }, 250);

    connect();
  },
});
