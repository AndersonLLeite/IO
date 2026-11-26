# Servidor do Ataque Coordenado: extensão de aliança

O módulo `src/modules/ataque-coordenado.js` funciona com o protocolo atual do servidor
(`create_operation`, `join_operation`, `leave_operation`, `time_sync_request` e os eventos de resposta).
Para os aliados **verem as operações uns dos outros** e a **lista de participantes**, o servidor
precisa de tratar os eventos abaixo. Sem eles, o módulo continua a funcionar partilhando o código da sala.

## Eventos que o cliente envia

| Evento | Dados | O que o servidor deve fazer |
|---|---|---|
| `alliance_hello` | `{ allianceId, realm, player }` | Guardar no socket; `socket.join('ally:'+realm+':'+allianceId)`; emitir `alliance_state` para esse grupo |
| `create_operation` | campos atuais + `allianceId, realm, creator` | Guardar `allianceId/realm/creator` na operação; depois emitir `alliance_state` |
| `participant_update` | `{ roomId, player, province, travelMs, sendAt, sent, arrivalAt }` | Guardar em `op.participants[player]`; reenviar `participant_update` para a sala |
| `join_operation` | `{ roomId }` | Como hoje; além disso, enviar ao socket que entrou `participants` |
| `leave_operation` | `{ roomId, player }` | Como hoje; remover o participante; incluir `player` em `member_left` |

## Eventos que o cliente espera

- `alliance_state` → `{ online: [{ player }], operations: [{ roomId, targetId, targetName, impactTime, creator, memberCount }] }`
  (só operações da mesma aliança/reino e ainda por acontecer)
- `participants` → `{ roomId, list: [participante, ...] }`
- `participant_update` → o mesmo objeto recebido
- `member_left` → `{ memberCount, player }`

Reenvie `alliance_state` ao grupo quando alguém faz `alliance_hello`, se desliga, cria/entra/sai de uma operação, ou quando uma operação expira.

## Exemplo (Node + socket.io)

```js
const allyRoom = (s) => s.data.ally && `ally:${s.data.ally.realm}:${s.data.ally.allianceId}`;

async function pushAllianceState(io, room) {
  const [realm, allianceId] = room.split(':').slice(1);
  const sockets = await io.in(room).fetchSockets();
  const online = [...new Set(sockets.map((s) => s.data.ally.player))].map((player) => ({ player }));
  const ops = [...operations.values()]
    .filter((o) => String(o.allianceId) === allianceId && String(o.realm) === realm && o.impactTime > Date.now())
    .map(({ roomId, targetId, targetName, impactTime, creator, memberCount }) => ({ roomId, targetId, targetName, impactTime, creator, memberCount }));
  io.to(room).emit('alliance_state', { online, operations: ops });
}

io.on('connection', (socket) => {
  socket.on('alliance_hello', (d) => {
    if (!d || !d.allianceId) return;
    socket.data.ally = { allianceId: String(d.allianceId), realm: String(d.realm || ''), player: String(d.player || '?') };
    socket.join(allyRoom(socket));
    pushAllianceState(io, allyRoom(socket));
  });

  socket.on('participant_update', (p) => {
    const op = operations.get(p && p.roomId);
    if (!op || !socket.rooms.has(op.roomId)) return;
    op.participants = op.participants || {};
    op.participants[p.player] = p;
    socket.to(op.roomId).emit('participant_update', p);
  });

  socket.on('disconnect', () => { const r = allyRoom(socket); if (r) setTimeout(() => pushAllianceState(io, r), 100); });
  // ...handlers atuais; em join_operation: socket.emit('participants', { roomId, list: Object.values(op.participants || {}) })
});
```

Nota: o servidor não deve confiar cegamente em `allianceId`/`player` (vêm do cliente). Para uma aliança pequena isto chega; para algo mais rígido, valide por um segredo partilhado da aliança.
