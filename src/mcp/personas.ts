/**
 * El Garmin de alguien más, por la misma puerta.
 *
 * garmin_mcp inicia UNA sesión de Garmin al arrancar y contesta todo con ella:
 * no sabe quién pregunta. Por eso cada persona es otro contenedor igual, con
 * su propio volumen de tokens, y aquí se le da una ruta y una contraseña.
 *
 *   GARMIN_PERSONAS="camila=http://garmin-mcp-camila:8000/mcp"
 *   MCP_CLAVE_HASH_CAMILA=scrypt:…      (node src/mcp/clave.ts camila)
 *
 * Varias van separadas por espacios. Agregar a alguien es configuración: no
 * hay que tocar el código.
 */
export type Persona = { nombre: string; destino: URL; claveHash: string };

const NOMBRE = /^[a-z][a-z0-9]*$/;
const HASH = /^scrypt:[\w-]+:[\w-]+$/;

export const variableDeClave = (nombre: string) => `MCP_CLAVE_HASH_${nombre.toUpperCase()}`;
export const nombreValido = (nombre: string) => NOMBRE.test(nombre);

/**
 * Una entrada mal puesta se salta con un aviso, y su ruta no existe. No tira
 * el servidor: un error en lo de otra persona no debe dejar a Carlos sin el
 * suyo. Y sin contraseña propia no hay ruta: nunca se cae a la de él.
 */
export function leerPersonas(
	valor: string | undefined,
	env: Record<string, string | undefined>
): { personas: Persona[]; avisos: string[] } {
	const personas: Persona[] = [];
	const avisos: string[] = [];
	for (const entrada of (valor ?? '').split(/\s+/).filter(Boolean)) {
		const corte = entrada.indexOf('=');
		const nombre = entrada.slice(0, Math.max(corte, 0));
		const url = entrada.slice(corte + 1);
		const saltar = (porque: string) => avisos.push(`GARMIN_PERSONAS: se ignora "${nombre || entrada}": ${porque}`);

		if (!nombreValido(nombre)) saltar('va como nombre=url, con el nombre en minúsculas, sin acentos ni guiones');
		else if (personas.some((p) => p.nombre === nombre)) saltar('está repetido');
		else if (!/^https?:/.test(url) || !URL.canParse(url)) saltar('la URL no es válida');
		else {
			const claveHash = env[variableDeClave(nombre)];
			if (!claveHash) saltar(`falta ${variableDeClave(nombre)}`);
			else if (!HASH.test(claveHash)) saltar(`${variableDeClave(nombre)} no es un hash de clave.ts`);
			else personas.push({ nombre, destino: new URL(url), claveHash });
		}
	}
	return { personas, avisos };
}
