import type { RequestHandler } from 'express';

/**
 * Lo que rodea a las rutas del MCP y no es MCP ni OAuth: dejar rastro de
 * quién llamó y dejar pasar al navegador de Claude.
 */

const limpio = (s: string | undefined, max: number) => (s ?? '-').replace(/[^\x20-\x7e]/g, '?').slice(0, max) || '-';

/**
 * Una línea por petición, al cerrar la respuesta. Sin esto, un conector que
 * deja de funcionar no deja nada que leer: ni si claude.ai llegó a tocar la
 * puerta. La hora la pone Docker (`docker logs -t hipolog-mcp`).
 *
 * Solo método, ruta, estado, duración, IP, origen y agente. Nunca el cuerpo,
 * el Authorization ni la query, que en /authorize lleva el reto y el estado.
 */
export function bitacora(escribir: (linea: string) => void = console.log): RequestHandler {
	return (req, res, next) => {
		const inicio = Date.now();
		// La ruta se toma ya: dentro de un `app.use('/mcp', …)` Express la recorta.
		const ruta = req.path;
		// 'close' y no 'finish': un stream que el cliente corta también cuenta.
		res.once('close', () => {
			escribir(
				`${req.method} ${ruta} ${res.statusCode} ${Date.now() - inicio}ms ip=${limpio(req.ip, 45)} ` +
					`origen=${limpio(req.get('origin'), 60)} agente="${limpio(req.get('user-agent'), 80)}"`
			);
		});
		next();
	};
}

/**
 * CORS para los orígenes dados (los de Claude). Una página web que llama al
 * MCP manda antes un OPTIONS sin token; si eso contesta 401 sin estas
 * cabeceras, el navegador no dice "falta el token": dice que no hubo
 * servidor.
 *
 * No abre nada: el MCP se protege con el token, no con cookies, así que una
 * página ajena no tiene con qué entrar aunque pudiera llamar. Y a un origen
 * que no está en la lista no se le contesta distinto que antes.
 */
export function cors(origenes: string[]): RequestHandler {
	return (req, res, next) => {
		const origen = req.get('origin');
		if (!origen || !origenes.includes(origen)) return next();
		res.setHeader('Access-Control-Allow-Origin', origen);
		res.setHeader('Vary', 'Origin');
		// Para que la página pueda leer el 401 (dónde autorizar) y la sesión.
		res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
		if (req.method !== 'OPTIONS') return next();
		res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE');
		res.setHeader(
			'Access-Control-Allow-Headers',
			req.get('access-control-request-headers') ?? 'authorization, content-type, mcp-session-id, mcp-protocol-version'
		);
		res.setHeader('Access-Control-Max-Age', '600');
		res.status(204).end();
	};
}
