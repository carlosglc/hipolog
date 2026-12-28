import express from 'express';
import {
	createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthMetadataRouter, mcpAuthRouter
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CABECERAS_LOGIN, ORIGENES_PERMITIDOS, ProveedorHipolog, paginaLogin, type Recurso } from './auth.ts';
import { Datos } from './datos.ts';
import { crearServidor } from './herramientas.ts';
import { bitacora, cors } from './http.ts';
import { pasarela, soloPara } from './pasarela.ts';
import { leerPersonas } from './personas.ts';

/**
 * Servidor MCP remoto de hipolog, para conectarlo como conector de claude.ai.
 *
 *   MCP_URL_PUBLICA   https://homie-lab.tail48b215.ts.net:8443  (la de Funnel)
 *   MCP_CLAVE_HASH    sale de `node src/mcp/clave.ts`
 *   HIPOLOG_DB        la base de la app
 *   MCP_AUTH_DB       clientes y tokens de OAuth, aparte
 *   CARELINK_URL      el proxy del sensor, igual que la app
 *   GARMIN_MCP_URL    opcional: el /mcp de garmin_mcp, que sale por /garmin/mcp
 *   GARMIN_PERSONAS   opcional: el Garmin de alguien más, con su propia
 *                     contraseña (personas.ts): "camila=http://…:8000/mcp"
 *                     sale por /garmin-camila/mcp con MCP_CLAVE_HASH_CAMILA
 *
 * Sin estado entre peticiones: cada POST a /mcp arma su servidor y su
 * transporte. Un reinicio del contenedor no tira ninguna sesión.
 */

const requerida = (n: string) => {
	const v = process.env[n];
	if (!v) throw new Error(`Falta ${n}`);
	return v;
};

const publica = new URL(requerida('MCP_URL_PUBLICA'));
const urlMcp = new URL('/mcp', publica);

// Garmin es otro conector en claude.ai, con su propia URL y su propio token,
// pero el mismo login: mismo nodo de Tailscale, misma contraseña.
const garmin = process.env.GARMIN_MCP_URL ? new URL(process.env.GARMIN_MCP_URL) : null;
const PUEDE_GARMIN =
	'entrar a tu cuenta de Garmin Connect: leer actividades, sueño y salud, y también cambiarlas ' +
	'(crear, editar y borrar entrenamientos, actividades, peso y comidas).';

/** Lo que sale por la pasarela: una cuenta de Garmin por entrada. */
const garmins: (Recurso & { destino: URL })[] = [];
if (garmin) {
	garmins.push({
		recurso: new URL('/garmin/mcp', publica),
		destino: garmin,
		permiso: { nombre: 'Garmin Connect', puede: PUEDE_GARMIN }
	});
}
const { personas, avisos } = leerPersonas(process.env.GARMIN_PERSONAS, process.env);
for (const a of avisos) console.warn(a);
for (const p of personas) {
	garmins.push({
		recurso: new URL(`/garmin-${p.nombre}/mcp`, publica),
		destino: p.destino,
		permiso: { nombre: `Garmin Connect de ${p.nombre}`, puede: PUEDE_GARMIN },
		claveHash: p.claveHash
	});
}

const proveedor = new ProveedorHipolog(
	process.env.MCP_AUTH_DB ?? '/datos/mcp-auth.db',
	requerida('MCP_CLAVE_HASH'),
	garmins
);
const datos = new Datos(process.env.HIPOLOG_DB ?? '/datos/hipolog.db');

const app = express();
// Todo entra por Funnel (tailscaled en el host, un salto). Sin esto, el
// límite de peticiones del SDK vería una sola IP para todo internet.
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(bitacora());
app.use(['/mcp', ...garmins.map((g) => g.recurso.pathname)], cors(ORIGENES_PERMITIDOS));

app.use(
	mcpAuthRouter({
		provider: proveedor,
		issuerUrl: publica,
		resourceServerUrl: urlMcp,
		resourceName: 'hipolog'
	})
);

app.post('/login', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
	const solicitud = String(req.body?.solicitud ?? '');
	const r = proveedor.login(solicitud, String(req.body?.clave ?? ''));
	if ('redirigir' in r) return res.redirect(302, r.redirigir);
	res.status(r.status).set(CABECERAS_LOGIN).type('html').send(paginaLogin(solicitud, undefined, r.error, proveedor.permiso(solicitud)));
});

const metadataMcp = getOAuthProtectedResourceMetadataUrl(urlMcp);
app.post(
	'/mcp',
	requireBearerAuth({ verifier: proveedor, resourceMetadataUrl: metadataMcp }),
	// Aquí está la glucosa: un token de Garmin, de quien sea, no la abre.
	soloPara(urlMcp, metadataMcp),
	express.json({ limit: '256kb' }),
	async (req, res) => {
		const servidor = crearServidor(datos);
		const transporte = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		res.on('close', () => {
			transporte.close();
			servidor.close();
		});
		await servidor.connect(transporte);
		await transporte.handleRequest(req, res, req.body);
	}
);

// Sin sesiones no hay stream de servidor ni nada que cerrar.
app.all('/mcp', (_req, res) => {
	res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Solo POST' }, id: null });
});

for (const g of garmins) {
	const metadata = getOAuthProtectedResourceMetadataUrl(g.recurso);
	// Solo agrega /.well-known/oauth-protected-resource/<su ruta>: lo demás ya
	// lo contestó mcpAuthRouter, que va montado antes.
	app.use(
		mcpAuthMetadataRouter({
			oauthMetadata: createOAuthMetadata({ provider: proveedor, issuerUrl: publica }),
			resourceServerUrl: g.recurso,
			resourceName: g.permiso.nombre
		})
	);
	app.all(
		g.recurso.pathname,
		requireBearerAuth({ verifier: proveedor, resourceMetadataUrl: metadata }),
		soloPara(g.recurso, metadata, g.claveHash !== undefined),
		express.raw({ type: () => true, limit: '1mb' }),
		pasarela(g.destino, g.permiso.nombre)
	);
}

app.get('/salud', (_req, res) => {
	res.type('text').send('ok');
});

const puerto = Number(process.env.PORT ?? 3001);
app.listen(puerto, '0.0.0.0', () => {
	console.log(`hipolog-mcp en :${puerto}, público como ${[urlMcp, ...garmins.map((g) => g.recurso)].map((u) => u.href).join(' y ')}`);
});
