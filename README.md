# hipolog

Registro de tabletas de glucosa: **cuándo las tomo, por qué, y cuánto me
duran**. SvelteKit + adapter-node + SQLite. Sin dependencias de runtime: la
base se maneja con `node:sqlite`, que viene en Node ≥ 22.

No es un dispositivo médico. Es una libreta que sabe sumar.

## Las dos cosas que modela

| | Qué guarda | Tabla |
|---|---|---|
| **Eventos** | fecha, hora, tabletas, contexto (ejercicio / antes de comer / nocturna / insulina de más / sin razón clara), glucosa y flechas opcionales, nota | `tomas` |
| **Inventario** | compras: frascos × tabletas, costo, marca | `compras` |

El stock es `comprado − consumido`. De ahí salen las cuatro cifras de arriba:
**quedan**, **te duran** (a tu ritmo actual), **ritmo por semana** y **costo
mensual estimado**.

El ritmo promedia una ventana de 30 días, pero si tu historial es más corto usa
los días que existan — si no, los primeros días proyectarían meses de
existencias que no tienes.

## Capturar desde el celular

La pantalla está hecha para usarse **a media corrida y bajando**: tres botones
grandes, `+1 / +2 / +4`, un tap y queda registrado con la hora actual. Los chips
de contexto y flechas son opcionales y se tocan *antes* del botón.

Para registrar algo después, `Otra hora, glucosa o nota` abre fecha, hora,
glucosa, cantidad libre (acepta medias tabletas) y nota.

## El sensor (opcional, apagada por default)

Con `CARELINK_URL` apuntando al proxy REST de
`carelink-python-client` (`carelink_client2_proxy.py`, puerto 8081), hipolog
agrega tres cosas:

1. **Tile "Ahora"**: glucosa y flecha del momento, en verde/rojo/ámbar según
   el rango, con hace cuánto llegó la lectura.
2. **Curva de 24 h con tus tomas encima**: un solo eje, la glucosa; las tomas
   son marcas verticales. Lo que pasa *después* de cada marca es la respuesta
   a si las tabletas alcanzaron.
3. **"Cada tableta sube X mg/dL"**: promedio real medido a los 30 minutos.

### Por qué importa persistirlo aquí

CareLink solo expone ~24 h y `glucose-pipeline` todavía no persiste nada
(`[ ] Schema and persistence`). Si nadie copia la curva alrededor de una
hipoglucemia, ese dato **se pierde**. hipolog guarda por evento la glucosa del
momento y la de 30 minutos después (`glucosa`, `glucosa30`), así que el
historial se conserva aunque el sensor ya no lo tenga.

El relleno se hace **al cargar la página**, no con un temporizador: si el
contenedor se reinicia, en la siguiente visita se recupera solo, porque la
ventana de 24 h del proxy alcanza cualquier toma del día.

### De dónde salió el shape (no lo adiviné)

- `glucose-pipeline` **no tiene REST API**: `api/`, `core/`, `ingest/` y `cli/`
  solo tienen `.gitkeep`, y su README marca `[ ] REST API`. Lo único que corre
  ahí es `mcp/server.py`, un servidor MCP **por stdio** — nada que llamar por
  HTTP.
- El REST que sí existe es el de upstream, `carelink_client2_proxy.py`:
  `GET /carelink/` (payload completo, con `sgs`) y `GET /carelink/nohistory`.
  Baja de CareLink cada 300 s y sirve de memoria, así que consultarlo es
  barato.
- Los campos salieron de los volcados reales en
  `~/Projects/carelink-python-client/data-2026*.json`:
  `lastSG = {kind, version, sg, sensorState, timestamp}`, `sgs[]` con 288
  lecturas de 24 h, `lastSGTrend`, y `markers` con
  `INSULIN / MEAL / LOW_GLUCOSE_SUSPENDED / AUTO_BASAL_DELIVERY`.
- `sg: 0` **no es cero**, es "todavía no hay lectura": se normaliza a `null` en
  un solo lugar (`src/lib/glucosa.ts`), igual que hace el MCP.
- Los `timestamp` son ISO **naive y ya locales** (`2026-09-10T22:47:31`): se
  parten con una expresión regular, nunca con `new Date(iso)`.
- De `lastSGTrend` solo observé `'UP'` y `'DOWN'` en los volcados. Las flechas
  se deducen del patrón del nombre (`…_DOUBLE`, `…_TRIPLE`) y **lo que no se
  reconoce se muestra crudo**: mejor una cadena rara visible que una flecha
  equivocada.

### Si el sensor no está

Sin `CARELINK_URL`, o si el proxy no responde, o tarda, o contesta raro: la
lectura devuelve `null`, no se dibuja la curva, no aparece el tile, y **el
registro de tabletas funciona exactamente igual**. Ningún tap espera a la red:
la glucosa se copia después, en el siguiente load.

### Para que funcione en el homelab

El proxy necesita correr en algún lado con el `logindata.json` de CareLink:

```bash
# en el homelab, junto a carelink-python-client
python3 carelink_client2_proxy.py   # escucha en 0.0.0.0:8081
```

Ojo: ese proxy **no tiene autenticación** (su propio código dice
`# Security checks (if any) / TODO`) y manda `Access-Control-Allow-Origin: *`.
Déjalo solo en la LAN.

## Deploy (homie-lab.local, Docker)

Puerto elegido: **8477** → 3000 del contenedor. Está libre de los tuyos (5000
Kavita, 8096 Jellyfin, 8080) y no choca con los defaults típicos de homelab
(8123 Home Assistant, 8384 Syncthing, 9000 Portainer, 3000 Grafana…).

```bash
# en el server
mkdir -p /home/jerry/docker/hipolog
rsync -a --exclude node_modules --exclude datos ./ jerry@homie-lab.local:/home/jerry/docker/hipolog/
ssh jerry@homie-lab.local 'cd /home/jerry/docker/hipolog && docker compose up -d --build'
```

Queda en `http://homie-lab.local:8477`.

- La base vive en el volumen `hipolog-datos`, montado en `/datos`
  (`HIPOLOG_DB=/datos/hipolog.db`). Sobrevive a `docker compose down` y a
  reconstruir la imagen.
- `ORIGIN` debe coincidir con la URL por la que entras; adapter-node valida el
  origen de los POST y sin eso los formularios fallan con 403.
- Respaldo: `docker run --rm -v hipolog-datos:/d -v $PWD:/b alpine tar czf /b/hipolog-$(date +%F).tgz /d`

Sin auth: es LAN. No lo publiques a internet — son datos médicos.

## Conector MCP (claude.ai)

`src/mcp/` es un servidor MCP remoto para que Claude consulte el registro
desde claude.ai (web o iPhone). Corre en su propio contenedor, `hipolog-mcp`,
sobre la misma base.

| Herramienta | Qué hace |
|---|---|
| `tomas` | cada tap entre dos fechas |
| `episodios` | las bajas, agrupando taps a ≤15 min (`episodios.ts`) |
| `resumen` | lo mismo que el tablero (`resumir`) |
| `sensor` | glucosa actual, estado de la bomba y lecturas de las últimas horas |
| `sensor_resumen` | promedio, extremos y % bajo / en rango / alto, hasta 24 h |
| `terapia` | bolos, comidas y eventos de la bomba, hasta 24 h |
| `sensor_diagnostico` | por qué no contesta el sensor, sin fallar |
| `preajustes` | geles, jugos y sus gramos |
| `registrar_toma` | agrega UNA toma; no edita ni borra |

- **Solo agrega.** Las consultas van por una conexión `readOnly`; la de
  escritura solo hace el INSERT de `registrar_toma`. Lo que entra por aquí
  lleva `cliente_id = mcp-…`. Rechaza horas futuras y una segunda toma de
  la misma fuente a la misma hora.
- **Publicado solo el MCP.** Lo expone `hipolog-mcp-ts`, un nodo de
  Tailscale propio (`hipolog-mcp.tail48b215.ts.net`) con Funnel en su 443
  (`tailscale/serve.json`). claude.ai solo se conecta por el 443, y el 443
  de homie-lab no se abre: Funnel va por puerto y expondría la app, que no
  tiene login. `127.0.0.1:8478` queda solo para pruebas locales. Al nodo
  hay que desactivarle *key expiry* en la consola de Tailscale.
- **OAuth de un solo usuario.** Solo se pueden registrar clientes que
  regresen a claude.ai, claude.com o loopback. Contraseña: su hash va en
  `.env.mcp` (fuera del repo); cinco fallos bloquean 15 min. Tokens hasheados
  en `/datos/mcp-auth.db`: acceso 1 h, refresh 60 días con rotación.
- Cambiar la contraseña: `node src/mcp/clave.ts`, poner el hash en
  `.env.mcp` y `docker compose up -d hipolog-mcp`.
- **Si un conector deja de funcionar**, lo primero es ver si claude.ai
  llegó: `docker logs -t --tail 50 hipolog-mcp` deja una línea por petición
  (método, ruta, estado, IP, origen; nunca cuerpos ni tokens). Si no hay
  líneas, el problema está antes: el nodo de Tailscale o el homelab.
- CORS solo para claude.ai y claude.com (`src/mcp/http.ts`).

En claude.ai: Settings → Connectors → Add custom connector →
`https://hipolog-mcp.tail48b215.ts.net/mcp`.

### El sensor: una sola fuente

Las cuatro herramientas del sensor leen el mismo
`carelink_client2_proxy` que la app (`CARELINK_URL`). Son las que tenía el
MCP local de `glucose-pipeline` (`get_current_glucose`,
`get_glucose_summary`, `get_glucose_readings`, `get_therapy_events`,
`diagnose_carelink`), que leía ese mismo proxy desde la PC por stdio: con
estas ya no hace falta, y se quita de `claude_desktop_config.json`.

### Garmin por la misma puerta

`garmin-mcp` (Taxuspt/garmin_mcp) corre en este compose con su transporte
HTTP, que no trae autenticación. No publica ningún puerto:
`src/mcp/pasarela.ts` lo saca por `/garmin/mcp` detrás del mismo OAuth. No
hay otro nodo de Tailscale, ni otro login, ni otra contraseña.

- En claude.ai es **otro conector**:
  `https://hipolog-mcp.tail48b215.ts.net/garmin/mcp`. Pide la misma
  contraseña, y la pantalla dice que es Garmin y que puede cambiar y borrar.
- Un token pedido para hipolog no abre Garmin, ni al revés (`soloPara`). Un
  cliente que no mande `resource` al autorizar sí abriría los dos.
- La sesión de Garmin se crea una vez en el homelab, y queda en el volumen
  `garmin-tokens`:
  `docker compose run --rm --entrypoint garmin-mcp-auth garmin-mcp`.
- Para exponer menos de las ~140 herramientas: `GARMIN_ENABLED_TOOLS` o
  `GARMIN_DISABLED_TOOLS` en el servicio `garmin-mcp` (README de upstream).
- Sin `GARMIN_MCP_URL` en `hipolog-mcp`, la ruta `/garmin/mcp` no existe.

### El Garmin de otra persona

`garmin_mcp` inicia una sola sesión de Garmin al arrancar y contesta todo con
ella: no sabe quién pregunta. Cada persona es entonces **otro contenedor
igual, con su propio volumen**, y su ruta y contraseña salen de configuración
(`src/mcp/personas.ts`). Agregar a alguien no toca el código:

1. En `compose.yaml`: un servicio como `garmin-mcp-camila`, su volumen, y
   `nombre=url` en `GARMIN_PERSONAS`.
2. `docker compose build hipolog-mcp garmin-mcp-camila`
3. `docker compose run --rm --no-deps hipolog-mcp node src/mcp/clave.ts camila`
   y **agregar** el renglón `MCP_CLAVE_HASH_CAMILA=…` a `.env.mcp`, sin tocar
   `MCP_CLAVE_HASH`.
4. `docker compose run --rm --entrypoint garmin-mcp-auth garmin-mcp-camila`:
   inicia sesión con su cuenta de Garmin.
5. `docker compose up -d garmin-mcp-camila hipolog-mcp`

Su conector es `https://hipolog-mcp.tail48b215.ts.net/garmin-camila/mcp`.

Quién abre qué:

| Contraseña | `/mcp` (glucosa) | `/garmin/mcp` | `/garmin-camila/mcp` |
|---|---|---|---|
| la de Carlos | sí | sí | no |
| la de Camila | no | no | sí |

Cinco intentos fallidos bloquean esa contraseña 15 minutos, no las demás. Si
falta el hash o está mal, esa ruta no existe y el log dice por qué; lo demás
sigue funcionando.

## Desarrollo

```bash
npm install
node scripts/seed.mjs   # carga los dos eventos del 21/09/2026 y un frasco
npm run dev             # http://127.0.0.1:3737
```

## Antes de dar algo por terminado

```bash
npm run check   # 0 errores
npm test        # src/lib y src/mcp
```

Y ábrelo en un navegador de verdad: `npm run build && node build`. El check y el
build compilan sin quejarse cosas que truenan al hidratar.

## Notas de implementación

- Las fechas se guardan como `YYYY-MM-DD` y las horas como `HH:MM`, **en hora
  local y por separado**. Nunca se construye un `Date` desde una cadena ISO: eso
  las interpreta en UTC y una toma de las 19:30 se corre de día.
- Todo el cálculo está en `src/lib/resumen.ts`, puro y sin tocar la base, para
  poder probarlo sin levantar nada.
- Los gramos por tableta son un ajuste (4 g por default, editable en *Compras e
  inventario*).
