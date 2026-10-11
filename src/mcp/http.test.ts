import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { bitacora, cors } from './http.ts';

const abiertos: Server[] = [];
afterEach(() => {
	for (const s of abiertos.splice(0)) {
		s.closeAllConnections();
		s.close();
	}
});

/** Una ruta que, como el MCP sin token, siempre contesta 401. */
async function servidor() {
	const lineas: string[] = [];
	const app = express();
	app.use(bitacora((l) => lineas.push(l)));
	app.use('/mcp', cors(['https://claude.ai']));
	app.all('/mcp', (_req, res) =>
		void res.status(401).set('WWW-Authenticate', 'Bearer error="invalid_token", error_description="El token se emitió para otro recurso"').json({})
	);
	const s = createServer(app);
	abiertos.push(s);
	await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
	return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/mcp`, lineas };
}

const preflight = (url: string, origen: string) =>
	fetch(url, {
		method: 'OPTIONS',
		headers: { origin: origen, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' }
	});

test('el navegador de Claude pasa el preflight y puede leer el 401', async () => {
	const { url, lineas } = await servidor();
	const p = await preflight(url, 'https://claude.ai');
	assert.equal(p.status, 204);
	// Aunque lo conteste un middleware montado en /mcp, la bitácora anota la ruta entera.
	for (let i = 0; i < 50 && !lineas.length; i++) await new Promise((ok) => setTimeout(ok, 10));
	assert.match(lineas[0], /^OPTIONS \/mcp 204 /);
	assert.equal(p.headers.get('access-control-allow-origin'), 'https://claude.ai');
	assert.equal(p.headers.get('access-control-allow-headers'), 'authorization,content-type');
	assert.ok(p.headers.get('access-control-allow-methods')!.includes('POST'));

	const r = await fetch(url, { method: 'POST', headers: { origin: 'https://claude.ai' }, body: '{}' });
	assert.equal(r.status, 401);
	assert.equal(r.headers.get('access-control-allow-origin'), 'https://claude.ai');
	assert.ok(r.headers.get('access-control-expose-headers')!.includes('WWW-Authenticate'));
});

test('a otro origen, o sin origen, se le contesta igual que antes', async () => {
	const { url } = await servidor();
	for (const r of [await preflight(url, 'https://evil.example'), await fetch(url, { method: 'POST', body: '{}' })]) {
		assert.equal(r.status, 401);
		assert.equal(r.headers.get('access-control-allow-origin'), null);
	}
});

test('la bitácora deja una línea por petición, sin query ni token', async () => {
	const { url, lineas } = await servidor();
	await fetch(`${url}?code=secreto&state=abc`, {
		method: 'POST',
		headers: { authorization: 'Bearer muy-secreto', origin: 'https://claude.ai', 'user-agent': 'prueba\t/1' },
		body: '{"clave":"x"}'
	});
	for (let i = 0; i < 50 && !lineas.length; i++) await new Promise((ok) => setTimeout(ok, 10));
	assert.equal(lineas.length, 1);
	// Dice que venía token y por qué rebotó, pero no cuál token.
	assert.match(
		lineas[0],
		/^POST \/mcp 401 \d+ms token=sí motivo="El token se emitió para otro recurso" ip=\S+ origen=https:\/\/claude\.ai agente="prueba\?\/1"$/
	);
	assert.ok(!/secreto|state|clave/.test(lineas[0]));
});
