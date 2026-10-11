import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { pasarela, soloPara } from './pasarela.ts';

const GARMIN = new URL('https://mcp.example/garmin/mcp');
const METADATA = 'https://mcp.example/.well-known/oauth-protected-resource/garmin/mcp';

// Un servidor que se queda escuchando no deja terminar la corrida: se cierran
// todos al acabar cada test, haya pasado o no.
const abiertos: Server[] = [];
afterEach(() => {
	for (const s of abiertos.splice(0)) cerrar(s);
});
const cerrar = (s: Server) => {
	s.closeAllConnections();
	s.close();
};
const escuchar = (s: Server) =>
	new Promise<string>((ok) => {
		abiertos.push(s);
		s.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
	});

/** Un servidor de atrás que contesta como el transporte HTTP de MCP: SSE y con sesión. */
async function atras() {
	const visto: { metodo: string; cabeceras: IncomingHttpHeaders; cuerpo: string }[] = [];
	const s = createServer((req, res) => {
		let cuerpo = '';
		req.on('data', (c) => (cuerpo += c));
		req.on('end', () => {
			visto.push({ metodo: req.method!, cabeceras: req.headers, cuerpo });
			if (req.method === 'DELETE') return void res.writeHead(200).end();
			res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sesion-1', 'x-interno': 'no-debe-salir' });
			res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { eco: cuerpo } })}\n\n`);
			if (req.method === 'POST') res.end(); // el GET se queda abierto, como el stream del servidor
		});
	});
	return { url: await escuchar(s), visto, cerrar: () => cerrar(s) };
}

/** La pasarela con un `requireBearerAuth` de mentiras que pone el recurso del token. */
async function delante(destino: string, recursoDelToken?: string) {
	const app = express();
	app.all(
		'/garmin/mcp',
		(req, _res, next) => {
			(req as unknown as { auth: object }).auth = { resource: recursoDelToken ? new URL(recursoDelToken) : undefined };
			next();
		},
		soloPara(GARMIN, METADATA),
		express.raw({ type: () => true, limit: '1mb' }),
		pasarela(new URL(destino), 'Garmin Connect')
	);
	const s = createServer(app);
	return { url: `${await escuchar(s)}/garmin/mcp` };
}

test('pasa el POST con las cabeceras de MCP y regresa el SSE y la sesión', async () => {
	const a = await atras();
	const d = await delante(`${a.url}/mcp`, GARMIN.href);
	const cuerpo = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
	const r = await fetch(d.url, {
		method: 'POST',
		headers: {
			authorization: 'Bearer secreto-de-la-pasarela',
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
			'mcp-session-id': 'sesion-1',
			'mcp-protocol-version': '2025-06-18',
			cookie: 'a=b'
		},
		body: cuerpo
	});
	assert.equal(r.status, 200);
	assert.equal(r.headers.get('content-type'), 'text/event-stream');
	assert.equal(r.headers.get('mcp-session-id'), 'sesion-1');
	assert.equal(r.headers.get('x-interno'), null);
	assert.ok((await r.text()).includes('tools/list'));

	const v = a.visto[0];
	assert.equal(v.cuerpo, cuerpo);
	assert.equal(v.cabeceras['mcp-session-id'], 'sesion-1');
	assert.equal(v.cabeceras['mcp-protocol-version'], '2025-06-18');
	// El token es de la pasarela: al de atrás no le llega, ni las cookies.
	assert.equal(v.cabeceras.authorization, undefined);
	assert.equal(v.cabeceras.cookie, undefined);
});

test('el GET deja abierto el stream y el DELETE cierra la sesión', async () => {
	const a = await atras();
	const d = await delante(`${a.url}/mcp`, GARMIN.href);
	const corte = new AbortController();
	const r = await fetch(d.url, { headers: { accept: 'text/event-stream', 'mcp-session-id': 'sesion-1' }, signal: corte.signal });
	// El primer evento llega sin que el stream haya terminado.
	const { value } = await r.body!.getReader().read();
	assert.ok(new TextDecoder().decode(value).startsWith('event: message'));
	corte.abort();

	assert.equal((await fetch(d.url, { method: 'DELETE', headers: { 'mcp-session-id': 'sesion-1' } })).status, 200);
	assert.deepEqual(a.visto.map((x) => x.metodo), ['GET', 'DELETE']);
	assert.equal((await fetch(d.url, { method: 'PUT' })).status, 405);
});

test('si el servidor de atrás está caído contesta 502, no se cuelga', async () => {
	const a = await atras();
	a.cerrar();
	const d = await delante(`${a.url}/mcp`, GARMIN.href);
	const r = await fetch(d.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
	assert.equal(r.status, 502);
	assert.match(((await r.json()) as { error: { message: string } }).error.message, /Garmin Connect no responde/);
});

test('un token pedido para hipolog no abre Garmin', async () => {
	const a = await atras();
	const d = await delante(`${a.url}/mcp`, 'https://mcp.example/mcp');
	const r = await fetch(d.url, { method: 'POST', body: '{}' });
	assert.equal(r.status, 401);
	assert.ok(r.headers.get('www-authenticate')!.includes(`resource_metadata="${METADATA}"`));
	assert.equal(a.visto.length, 0);

	// Sin recurso (el cliente no lo mandó) no hay contra qué comparar: pasa.
	const sin = await delante(`${a.url}/mcp`);
	assert.equal((await fetch(sin.url, { method: 'POST', body: '{}' })).status, 200);
});
