import {
	aMinutos, flechaDe, normalizarEventos, normalizarLecturas, partirTimestamp,
	type EventoTerapia, type Lectura
} from '../glucosa.ts';
import { ahora, diasEntre, hoy } from '../fechas.ts';

/**
 * Lector del proxy REST de carelink-python-client
 * (`carelink_client2_proxy.py`, puerto 8081). Ese proceso baja de CareLink
 * cada 300 s y sirve lo último desde memoria, así que consultarlo es barato
 * y no golpea al vendor.
 *
 *   CARELINK_URL=http://homie-lab.local:8081
 *
 * Si la variable no está, si el proxy no responde, si tarda, o si el payload
 * viene raro: devuelve null y hipolog funciona exactamente igual que sin
 * integración. Registrar una toma NUNCA depende de esto.
 */

export type Estado = {
	sg: number | null;
	flecha: string;
	fecha: string;
	hora: string;
	lecturas: Lectura[];
};

/** Lo que la bomba y el sensor dicen de sí mismos. null = el payload no lo trae. */
export type Dispositivo = {
	insulina_activa: number | null;
	smartguard: string | null;
	bomba_suspendida: boolean | null;
	sensor_comunica: boolean | null;
	sensor_horas: number | null;
	reservorio: number | null;
};

/** Lo de `Estado` más lo que solo usa el MCP: la app no carga con ello. */
export type EstadoCompleto = Estado & { dispositivo: Dispositivo; eventos: EventoTerapia[] };

type Bajada = { dato: EstadoCompleto | null; fallo: string | null; at: number };

let cache: Bajada | null = null;
const TTL_MS = 60_000; // el proxy se refresca cada 5 min; 1 min basta y sobra

// A milésimas: CareLink manda floats de 32 bits (1.6749999523162842 por 1.675).
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
const bool = (x: unknown) => (typeof x === 'boolean' ? x : null);

/**
 * Una sola bajada para todos. Nunca lanza: lo que salió mal queda en `fallo`,
 * que solo le importa al diagnóstico.
 */
async function bajar(fresco = false): Promise<Bajada> {
	if (!fresco && cache && Date.now() - cache.at < TTL_MS) return cache;

	const base = process.env.CARELINK_URL;
	let dato: EstadoCompleto | null = null;
	let fallo: string | null = null;
	if (!base) fallo = 'CARELINK_URL no está configurada.';
	else {
		try {
			const res = await fetch(`${base.replace(/\/$/, '')}/carelink/`, {
				signal: AbortSignal.timeout(Number(process.env.CARELINK_TIMEOUT_MS ?? 2500))
			});
			if (!res.ok) fallo = `El proxy contestó HTTP ${res.status}.`;
			else {
				const json = (await res.json()) as Record<string, any> | null;
				// El proxy devuelve el recentData completo; el MCP usa patientData.
				const pd = json?.patientData ?? json;
				const lecturas = normalizarLecturas(pd?.sgs);
				const sgCrudo = Number(pd?.lastSG?.sg);
				const sg = Number.isFinite(sgCrudo) && sgCrudo > 0 ? sgCrudo : null;
				const p = partirTimestamp(String(pd?.lastSG?.timestamp ?? '')) ?? lecturas.at(-1) ?? null;
				if (p) {
					dato = {
						sg: sg ?? lecturas.at(-1)?.sg ?? null,
						flecha: flechaDe(pd?.lastSGTrend),
						fecha: p.fecha,
						hora: p.hora,
						lecturas,
						dispositivo: {
							insulina_activa: num(pd?.activeInsulin?.amount),
							smartguard: typeof pd?.therapyAlgorithmState?.autoModeShieldState === 'string'
								? pd.therapyAlgorithmState.autoModeShieldState
								: null,
							bomba_suspendida: bool(pd?.pumpSuspended),
							sensor_comunica: bool(pd?.gstCommunicationState),
							sensor_horas: num(pd?.sensorDurationHours),
							reservorio: num(pd?.reservoirRemainingUnits)
						},
						eventos: normalizarEventos(pd?.markers)
					};
				} else {
					// El proxy sirve `null` hasta su primera bajada buena.
					fallo = pd
						? 'El proxy contestó, pero el payload no trae lecturas ni lastSG.'
						: 'El proxy está arriba pero todavía no tiene datos: baja al arrancar y cada 300 s. ' +
							'Si sigue vacío, falló su credencial de CareLink (ver ~/carelink-proxy.log en el homelab).';
				}
			}
		} catch (e) {
			// sensor fuera de alcance, proxy caído, red mala: para la app da igual
			const err = e as Error & { cause?: { code?: string } };
			if (err.name === 'TimeoutError') fallo = 'El proxy no contestó a tiempo.';
			else if (err.name === 'SyntaxError') fallo = 'El proxy contestó algo que no es JSON.';
			else fallo = `No se pudo conectar con el proxy (${err.cause?.code ?? err.message}).`;
		}
	}
	cache = { dato, fallo, at: Date.now() };
	return cache;
}

export async function leerCarelink(): Promise<Estado | null> {
	const d = (await bajar()).dato;
	return d && { sg: d.sg, flecha: d.flecha, fecha: d.fecha, hora: d.hora, lecturas: d.lecturas };
}

export async function leerCarelinkCompleto(): Promise<EstadoCompleto | null> {
	return (await bajar()).dato;
}

export type Diagnostico = {
	url: string | null;
	ok: boolean;
	fallo?: string;
	lecturas?: number;
	ultima?: { fecha: string; hora: string; sg: number };
	minutos_desde_ultima?: number;
	aviso?: string;
};

/**
 * Por qué el sensor no contesta, como respuesta y no como error. Baja de
 * nuevo en vez de usar el caché: se llama justo cuando algo acaba de fallar.
 */
export async function diagnosticarCarelink(): Promise<Diagnostico> {
	const { dato, fallo } = await bajar(true);
	const d: Diagnostico = { url: process.env.CARELINK_URL ?? null, ok: dato !== null };
	if (!dato) return { ...d, fallo: fallo ?? 'Sin dato.' };

	d.lecturas = dato.lecturas.length;
	const u = dato.lecturas.at(-1);
	if (u) {
		d.ultima = { fecha: u.fecha, hora: u.hora, sg: u.sg };
		d.minutos_desde_ultima = diasEntre(u.fecha, hoy()) * 1440 + aMinutos(ahora()) - u.minutos;
		// Una bajada buena con lecturas viejas es otro problema: no es la
		// credencial, es que el teléfono dejó de subir.
		if (d.minutos_desde_ultima > 20) {
			d.aviso =
				'CareLink contesta pero la última lectura es vieja. La bomba solo llega a la nube por la app del ' +
				'teléfono: revisa que esté abierta y con Bluetooth.';
		}
	}
	return d;
}
