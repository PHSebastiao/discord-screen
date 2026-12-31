/**
 * O servidor de mídia, contra um LiveKit de mentira: quem passa pela porta, e se o
 * que passa chega inteiro.
 */
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import WebSocket, { WebSocketServer } from 'ws';
import { atenderUpgrade, lerConfig, permissao, rotas } from './sfu.js';

vi.spyOn(console, 'warn').mockImplementation(() => {});

const segredo = 's'.repeat(40);
const ouvir = (server) =>
  new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

let lk;
let porta;
let livekit;
let nosso;
const vistos = [];

beforeAll(async () => {
  livekit = createServer((req, res) => {
    vistos.push(req.url);
    res.end('motivo');
  });
  new WebSocketServer({ server: livekit }).on('connection', (ws, req) => {
    vistos.push(req.url);
    ws.on('message', (d, binary) => {
      if (d.toString() === 'tchau') ws.close(4001);
      else ws.send(d, { binary });
    });
  });
  lk = { chave: 'chave', segredo, interno: `http://127.0.0.1:${await ouvir(livekit)}` };

  const app = express();
  rotas(app, lk);
  nosso = createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  nosso.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (!atenderUpgrade(lk, wss, req, socket, head, url, url.pathname)) socket.destroy();
  });
  porta = await ouvir(nosso);
});

afterAll(() => {
  livekit.closeAllConnections();
  livekit.close();
  nosso.closeAllConnections();
  nosso.close();
});

const token = (de = lk) => permissao(de, { sala: 'tela-1', identidade: 'p1', publica: false });
const abrir = (caminho, t) =>
  new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${porta}${caminho}?access_token=${t}&x=1`);
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_q, r) => resolve(r.statusCode));
    ws.once('error', () => resolve('recusado'));
  });

describe('lerConfig', () => {
  it('fica desligado sem as chaves, e também com elas pela metade ou curtas', () => {
    expect(lerConfig({})).toBeNull();
    expect(lerConfig({ LIVEKIT_CHAVE: 'a' })).toBeNull();
    expect(lerConfig({ LIVEKIT_CHAVE: 'a', LIVEKIT_SEGREDO: 'curto' })).toBeNull();
  });

  it('aceita as duas, e tira a barra do endereço', () => {
    const env = { LIVEKIT_CHAVE: 'a', LIVEKIT_SEGREDO: segredo, LIVEKIT_INTERNO: 'http://lk:1/' };
    expect(lerConfig(env)).toEqual({ chave: 'a', segredo, interno: 'http://lk:1' });
  });
});

describe('permissao', () => {
  const video = (publica) =>
    JSON.parse(
      Buffer.from(
        permissao(lk, { sala: 's', identidade: 'i', publica }).split('.')[1],
        'base64url',
      ),
    ).video;

  it('separa quem publica de quem assiste', () => {
    expect(video(true)).toMatchObject({ room: 's', canPublish: true, canSubscribe: false });
    expect(video(false)).toMatchObject({ canPublish: false, canSubscribe: true });
    expect(video(false).canPublishSources).toEqual([]);
  });
});

describe('a sinalização', () => {
  it('repassa nos dois sentidos, inclusive o código de saída', async () => {
    const ws = await abrir('/sfu/rtc/v1', token());
    // Enviada já na abertura: o LiveKit pode ainda não ter atendido.
    ws.send('oi');
    expect((await new Promise((r) => ws.once('message', r))).toString()).toBe('oi');
    expect(vistos.at(-1)).toMatch(/^\/rtc\/v1\?access_token=.+&x=1$/);

    ws.send('tchau');
    expect(await new Promise((r) => ws.once('close', r))).toBe(4001);
  });

  it('recusa permissão que não assinamos, vencida ou malformada', async () => {
    expect(await abrir('/sfu/rtc', token({ ...lk, segredo: 'x'.repeat(40) }))).toBe(401);
    expect(await abrir('/sfu/rtc', 'a.b')).toBe(401);
    expect(await abrir('/sfu/rtc', `${token()}&access_token=${token()}`)).toBe(401);

    vi.useFakeTimers({ now: Date.now() - 3_600_000, toFake: ['Date'] });
    const velho = token();
    vi.useRealTimers();
    expect(await abrir('/sfu/rtc', velho)).toBe(401);
  });

  it('não deixa chegar ao resto da API do LiveKit', async () => {
    expect(await abrir('/sfu/twirp/livekit.RoomService/ListRooms', token())).toBe('recusado');
    const r = await fetch(`http://127.0.0.1:${porta}/sfu/twirp?access_token=${token()}`);
    expect(r.status).toBe(404);
  });

  it('responde por que uma conexão falhou', async () => {
    const base = `http://127.0.0.1:${porta}/sfu/rtc/v1/validate`;
    expect(await (await fetch(`${base}?access_token=${token()}`)).text()).toBe('motivo');
    expect((await fetch(`${base}?access_token=nada`)).status).toBe(401);
  });

  it('fecha a do navegador quando o LiveKit não atende', async () => {
    const fora = { ...lk, interno: 'http://127.0.0.1:1' };
    const wss = new WebSocketServer({ noServer: true });
    const server = createServer();
    server.on('upgrade', (req, s, h) => {
      const url = new URL(req.url, 'http://localhost');
      atenderUpgrade(fora, wss, req, s, h, url, url.pathname);
    });
    const p = await ouvir(server);
    const ws = new WebSocket(`ws://127.0.0.1:${p}/sfu/rtc?access_token=${token()}`);
    expect(await new Promise((r) => ws.once('close', r))).toBe(1011);
    server.close();
  });

  it('não atende nada sem LiveKit configurado', () => {
    expect(atenderUpgrade(null, null, {}, null, null, null, '/sfu/rtc')).toBe(false);
  });
});
