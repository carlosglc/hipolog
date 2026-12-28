import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashDeClave } from './auth.ts';

/**
 * El servidor de verdad, por HTTP: login, código, token y ruta, como lo hace
 * claude.ai. Lo que se prueba es quién abre qué cuando hay dos contraseñas.
 */

const CARLOS = 'clave-de-carlos';
const CAMILA = 'clave-de-camila';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const RUTAS = { hipolog: '/mcp', garmin: '/garmin/mcp', camila: '/garmin-camila/mcp' };

let base: string;
let proceso: ChildProcess;
const falsos: Server[] = [];
/** Qué cuentas de Garmin recibieron algo. */
let recibio: string[] = [];

const escuchar = (s: Server) =>
	new Promise<number>((ok) => s.listen(0, '127.0.0.1', () => ok((s.address() as AddressInfo).port)));

async function garminFalso(cuenta: string) {
	const s = createServer((req, res) => {
		recibio.push(cuenta);
		req.resume();
		res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ cuenta }));
	});
	falsos.push(s);
	return `http://127.0.0.1:${await escuchar(s)}/mcp`;
}

async function puertoLibre() {
	const s = createServer();
	const p = await escuchar(s);
	await new Promise((ok) => s.close(ok));
	return p;
}

before(async () => {
	const dir = mkdtempSync(join(tmpdir(), 'hipolog-server-'));
	new DatabaseSync(join(dir, 'hipolog.db')).exec('CREATE TABLE tomas (id INTEGER PRIMARY KEY)');
	const puerto = await puertoLibre();
	base = `http://localhost:${puerto}`;
	proceso = spawn(process.execPath, [fileURLToPath(new URL('./server.ts', import.meta.url))], {
		env: {
			PATH: process.env.PATH,
			PORT: String(puerto),
			MCP_URL_PUBLICA: base,
			HIPOLOG_DB: join(dir, 'hipolog.db'),
			MCP_AUTH_DB: join(dir, 'auth.db'),
			MCP_CLAVE_HASH: hashDeClave(CARLOS),
			GARMIN_MCP_URL: await garminFalso('carlos'),
			// "ana" no tiene contraseña: se ignora, y lo demás debe seguir.
			GARMIN_PERSONAS: `camila=${await garminFalso('camila')} ana=http://127.0.0.1:1/mcp`,
			MCP_CLAVE_HASH_CAMILA: hashDeClave(CAMILA)
		},
		stdio: ['ignore', 'pipe', 'inherit']
	});
	await new Promise<void>((ok, mal) => {
		proceso.once('exit', (c) => mal(new Error(`el servidor salió con ${c}`)));
		proceso.stdout!.on('data', (d) => String(d).includes('hipolog-mcp en') && ok());
	});
});

after(() => {
	proceso?.removeAllListeners('exit');
	proceso?.kill();
	for (const s of falsos) {
		s.closeAllConnections();
		s.close();
	}
});

let cliente: Promise<string> | undefined;
const registrar = () =>
	(cliente ??= fetch(`${base}/register`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', client_name: 'Claude' })
	}).then(async (r) => ((await r.json()) as { client_id: string }).client_id));

/** Hace el login completo. Regresa el token, o el estado con que rechazó la contraseña. */
async function entrar(clave: string, recurso?: string): Promise<{ token: string; refresco: string } | number> {
	const client_id = await registrar();
	const verificador = randomBytes(32).toString('base64url');
	const q = new URLSearchParams({
		client_id, response_type: 'code', redirect_uri: CALLBACK, code_challenge_method: 'S256',
		code_challenge: createHash('sha256').update(verificador).digest('base64url')
	});
	if (recurso !== undefined) q.set('resource', new URL(recurso, base).href);
	const html = await (await fetch(`${base}/authorize?${q}`)).text();
	const solicitud = /name="solicitud" value="([^"]+)"/.exec(html)![1];
	const login = await fetch(`${base}/login`, {
		method: 'POST', redirect: 'manual', body: new URLSearchParams({ solicitud, clave })
	});
	if (login.status !== 302) return login.status;
	const code = new URL(login.headers.get('location')!).searchParams.get('code')!;
	return canjear({ grant_type: 'authorization_code', code, code_verifier: verificador, redirect_uri: CALLBACK });
}

async function canjear(datos: Record<string, string>) {
	const r = await fetch(`${base}/token`, {
		method: 'POST', body: new URLSearchParams({ client_id: await registrar(), ...datos })
	});
	assert.equal(r.status, 200);
	const t = (await r.json()) as { access_token: string; refresh_token: string };
	return { token: t.access_token, refresco: t.refresh_token };
}

const llamar = (ruta: string, token?: string) =>
	fetch(base + ruta, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
			...(token ? { authorization: `Bearer ${token}` } : {})
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
	});

/** Con qué estado contesta cada ruta a un token. */
async function abre(token?: string) {
	const r: Record<string, number> = {};
	for (const [nombre, ruta] of Object.entries(RUTAS)) r[nombre] = (await llamar(ruta, token)).status;
	return r;
}

async function token(clave: string, recurso?: string) {
	const t = await entrar(clave, recurso);
	assert.ok(typeof t === 'object', `el login contestó ${t}`);
	return t;
}

test('sin token, las tres rutas contestan 401 y dicen dónde autorizar', async () => {
	for (const ruta of Object.values(RUTAS)) {
		const r = await llamar(ruta);
		assert.equal(r.status, 401);
		const metadata = `${base}/.well-known/oauth-protected-resource${ruta}`;
		assert.ok(r.headers.get('www-authenticate')!.includes(metadata));
		assert.equal(((await (await fetch(metadata)).json()) as { resource: string }).resource, base + ruta);
	}
});

test('el navegador puede regresar a claude.ai después del login', async () => {
	// fetch no aplica CSP, así que los demás tests no ven este problema: con
	// form-action, Chrome bloquea el redirect al callback (ver auth.ts).
	const q = new URLSearchParams({
		client_id: await registrar(), response_type: 'code', redirect_uri: CALLBACK,
		code_challenge_method: 'S256', code_challenge: 'reto', resource: base + RUTAS.camila
	});
	const csp = (await fetch(`${base}/authorize?${q}`)).headers.get('content-security-policy')!;
	assert.match(csp, /default-src 'none'/);
	assert.match(csp, /frame-ancestors 'none'/);
	assert.doesNotMatch(csp, /form-action/);
});

test('la contraseña de Camila solo abre su Garmin, y llega a su cuenta', async () => {
	recibio = [];
	const t = await token(CAMILA, RUTAS.camila);
	assert.deepEqual(await abre(t.token), { hipolog: 401, garmin: 401, camila: 200 });
	assert.deepEqual(recibio, ['camila']);
	// Al renovarlo no gana nada.
	const t2 = await canjear({ grant_type: 'refresh_token', refresh_token: t.refresco });
	assert.deepEqual(await abre(t2.token), { hipolog: 401, garmin: 401, camila: 200 });
	// Tampoco si al renovar pide otro recurso.
	const t3 = await canjear({ grant_type: 'refresh_token', refresh_token: t2.refresco, resource: base + RUTAS.hipolog });
	assert.deepEqual(await abre(t3.token), { hipolog: 401, garmin: 401, camila: 200 });
});

test('la contraseña de Camila se rechaza para cualquier otro recurso, o sin recurso', async () => {
	for (const recurso of [RUTAS.hipolog, RUTAS.garmin, '/', '/garmin-camila', `${RUTAS.camila}/`]) {
		assert.equal(await entrar(CAMILA, recurso), 401, recurso);
		// Un login bueno entre medio, para no llegar a los cinco fallos de Carlos.
		await token(CARLOS, RUTAS.hipolog);
	}
	assert.equal(await entrar(CAMILA), 401);
	await token(CARLOS, RUTAS.hipolog);
});

test('la contraseña de Carlos no abre el Garmin de Camila', async () => {
	assert.equal(await entrar(CARLOS, RUTAS.camila), 401);
	// Ni con un token sin recurso o pedido para una ruta de más arriba.
	for (const recurso of [undefined, '/', '/garmin-camila', `${RUTAS.camila}/`]) {
		assert.equal((await abre((await token(CARLOS, recurso)).token)).camila, 401, String(recurso));
	}
});

test('cada token de Carlos abre lo suyo: el de Garmin ya no abre la glucosa', async () => {
	recibio = [];
	assert.deepEqual(await abre((await token(CARLOS, RUTAS.garmin)).token), { hipolog: 401, garmin: 200, camila: 401 });
	assert.deepEqual(recibio, ['carlos']);
	assert.deepEqual(await abre((await token(CARLOS, RUTAS.hipolog)).token), { hipolog: 200, garmin: 401, camila: 401 });
	// Como antes: un cliente que no manda `resource` abre las dos de Carlos.
	assert.deepEqual(await abre((await token(CARLOS)).token), { hipolog: 200, garmin: 200, camila: 401 });
});

test('una persona sin contraseña configurada no tiene ruta', async () => {
	assert.equal((await llamar('/garmin-ana/mcp', (await token(CARLOS)).token)).status, 404);
});

// Al final: deja bloqueada la contraseña de Camila.
test('cinco fallos de Camila la bloquean a ella y no a Carlos', async () => {
	await token(CAMILA, RUTAS.camila);
	for (let i = 0; i < 5; i++) assert.equal(await entrar('mala', RUTAS.camila), 401);
	assert.equal(await entrar(CAMILA, RUTAS.camila), 429);
	await token(CARLOS, RUTAS.hipolog);
});
