import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashDeClave } from './auth.ts';
import { leerPersonas } from './personas.ts';

const HASH = hashDeClave('abcde-fghjk-mnpqr-stuvw');
const URL_C = 'http://garmin-mcp-camila:8000/mcp';

test('una persona trae su destino y su propia contraseña', () => {
	const r = leerPersonas(`camila=${URL_C}  ana=http://garmin-mcp-ana:8000/mcp`, {
		MCP_CLAVE_HASH_CAMILA: HASH,
		MCP_CLAVE_HASH_ANA: HASH
	});
	assert.deepEqual(r.avisos, []);
	assert.deepEqual(r.personas.map((p) => [p.nombre, p.destino.href, p.claveHash]), [
		['camila', URL_C, HASH],
		['ana', 'http://garmin-mcp-ana:8000/mcp', HASH]
	]);
});

test('sin GARMIN_PERSONAS no hay nadie más', () => {
	for (const v of [undefined, '', '  ']) assert.deepEqual(leerPersonas(v, {}), { personas: [], avisos: [] });
});

test('sin contraseña propia no hay ruta: no se cae a la de Carlos', () => {
	const r = leerPersonas(`camila=${URL_C}`, { MCP_CLAVE_HASH: HASH });
	assert.deepEqual(r.personas, []);
	assert.match(r.avisos[0], /falta MCP_CLAVE_HASH_CAMILA/);
});

test('lo mal escrito se salta con aviso, y lo demás sigue', () => {
	const env = { MCP_CLAVE_HASH_CAMILA: HASH, MCP_CLAVE_HASH_ANA: 'la-clave-en-claro' };
	const r = leerPersonas(`../x=${URL_C} Camila=${URL_C} camila camila=ftp://x ana=${URL_C} camila=${URL_C} camila=${URL_C}`, env);
	assert.deepEqual(r.personas.map((p) => p.nombre), ['camila']);
	assert.equal(r.avisos.length, 6);
	// Si alguien pone la contraseña donde va el hash, no debe salir en el log.
	assert.ok(!r.avisos.join().includes('la-clave-en-claro'));
});
