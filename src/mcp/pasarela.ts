import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import type { Request, RequestHandler, Response } from 'express';
import { checkResourceAllowed } from '@modelcontextprotocol/sdk/shared/auth-utils.js';

/**
 * Pone otro servidor MCP detrás del OAuth de hipolog.
 *
 * Sirve para los que hablan HTTP pero no traen autenticación (garmin_mcp lo
 * dice en su README: "put it behind a reverse proxy"). Así no hace falta otro
 * nodo de Tailscale, ni otro login, ni otra contraseña: el servidor de atrás
 * no publica ningún puerto y solo se llega a él por aquí, ya con token.
 *
 * Es un tubo: no entiende MCP. Pasa POST, GET (el stream del servidor) y
 * DELETE (cerrar sesión) con las cabeceras del transporte, y regresa la
 * respuesta tal cual, sea JSON o SSE.
 */

const DE_IDA = ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'];
const DE_VUELTA = ['content-type', 'mcp-session-id', 'cache-control', 'allow'];
const METODOS = ['POST', 'GET', 'DELETE'];

const rpcError = (res: Response, status: number, mensaje: string) =>
	res.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message: mensaje }, id: null });

/** El cuerpo llega ya leído (`express.raw`), para que el límite de tamaño lo ponga Express. */
export function pasarela(destino: URL, nombre: string): RequestHandler {
	return async (req: Request, res: Response) => {
		if (!METODOS.includes(req.method)) return void rpcError(res.set('Allow', METODOS.join(', ')), 405, 'Método no permitido');

		// El Authorization NO pasa: el token es de esta pasarela, no del de atrás.
		const cabeceras: Record<string, string> = {};
		for (const c of DE_IDA) {
			const v = req.get(c);
			if (v) cabeceras[c] = v;
		}
		// Si Claude cuelga (o cierra el stream), se cuelga también hacia atrás.
		const corte = new AbortController();
		res.on('close', () => corte.abort());

		let r: globalThis.Response;
		try {
			r = await fetch(destino, {
				method: req.method,
				headers: cabeceras,
				body: req.method === 'POST' && Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : undefined,
				signal: corte.signal
			});
		} catch {
			if (!res.headersSent && !corte.signal.aborted) rpcError(res, 502, `${nombre} no responde.`);
			return;
		}

		res.status(r.status);
		for (const c of DE_VUELTA) {
			const v = r.headers.get(c);
			// setHeader y no res.set: Express le pega un charset al Content-Type.
			if (v) res.setHeader(c, v);
		}
		if (!r.body) return void res.end();
		res.flushHeaders(); // un stream SSE puede tardar en mandar su primer evento
		Readable.fromWeb(r.body as ReadableStream)
			.on('error', () => res.destroy())
			.pipe(res);
	};
}

/**
 * Un token solo abre el recurso para el que se pidió (RFC 8707): el permiso
 * que Carlos dio en la pantalla de login para hipolog ("solo agrega tomas")
 * no alcanza para Garmin, que sí puede borrar. Va después de
 * `requireBearerAuth`. Un token sin recurso es de un cliente que no lo mandó
 * al autorizar; no hay contra qué compararlo y pasa.
 *
 * `exacto` es para lo que es de otra persona: solo entra el token pedido para
 * ese recurso, tal cual. Los tokens sin recurso, o pedidos para toda la raíz,
 * salen de la contraseña de Carlos y ahí no deben pasar.
 */
export function soloPara(recurso: URL, urlMetadata: string, exacto = false): RequestHandler {
	return (req, res, next) => {
		const pedido = (req as Request & { auth?: { resource?: URL } }).auth?.resource;
		const pasa = exacto
			? pedido?.href === recurso.href
			: !pedido || checkResourceAllowed({ requestedResource: recurso, configuredResource: pedido });
		if (pasa) return next();
		const descripcion = 'El token se emitió para otro recurso';
		res
			.status(401)
			.set('WWW-Authenticate', `Bearer error="invalid_token", error_description="${descripcion}", resource_metadata="${urlMetadata}"`)
			.json({ error: 'invalid_token', error_description: descripcion });
	};
}
