# Bloque — panel de servidores Minecraft

Panel web local para crear y administrar servidores Minecraft en contenedores Docker.
Incluye consola y logs en vivo, administración de jugadores, propiedades del
servidor y copias/restauración de mundos.

## Requisitos

- Node.js LTS 22, 24 o 26.
- Docker Engine instalado y en ejecución.
- El usuario que ejecuta el panel debe poder usar Docker.

Desde **Dependencias** en el panel, una cuenta administradora puede revisar los
requisitos del host e instalar paquetes faltantes desde apt en Debian o Ubuntu
(`docker.io` y `tar`). La instalación requiere acceso administrativo no
interactivo; el panel no solicita ni almacena contraseñas. Los puntos de
restauración no requieren Btrfs.

## Inicio

En una instalación nueva, el panel genera un token de configuración inicial de
un solo uso y lo muestra en los logs. Consúltalo y úsalo en **Crear una** para
registrar la cuenta propietaria `deny`; sin ese token nadie puede reclamar la
cuenta. Para conservarlo, se guarda en `data/bootstrap-token` con permisos
privados. En Docker Compose puedes verlo con `docker compose logs panel`; en
CasaOS, abre los logs del contenedor `minecraft-docker-manager`. Una vez creada
la cuenta, el token se elimina y el registro se deshabilita. Desde **Usuarios**,
`deny` puede invitar cuentas con permisos limitados. La contraseña debe tener
al menos 12 caracteres y no superar 256 bytes.

Las cuentas y sus roles se guardan en `data/users.json`. Si aún no existe
`deny`, se podrá crear desde la página. Mantén el panel en `127.0.0.1` o en una
red confiable; no expongas el puerto directamente a Internet.

Arranca el panel:

```sh
npm start
```

Abre [http://127.0.0.1:3000](http://127.0.0.1:3000). Para cambiar la dirección o el puerto puedes seguir usando `HOST` y `PORT`, por ejemplo `HOST=127.0.0.1 PORT=3001 npm start`.

### Inicio con Docker Compose

Con Docker Engine y el plugin Docker Compose instalados, inicia el panel desde
la raíz del proyecto:

```sh
docker compose up -d --build
```

Abre los logs con `docker compose logs panel`, copia el token inicial y visita
[http://127.0.0.1:3000](http://127.0.0.1:3000) para registrar la cuenta `deny`.
Compose conserva las cuentas,
configuración y copias del panel en el volumen `panel_data`; los mundos de
Minecraft se guardan en los volúmenes Docker que crea el panel. Para cambiar el
puerto publicado, define `PANEL_PORT` al ejecutar Compose, por ejemplo
`PANEL_PORT=3001 docker compose up -d`.

Por defecto, el puerto del panel solo se publica en `127.0.0.1`. Para acceder
desde otro dispositivo, conserva este enlace local y usa un túnel SSH, o cambia
`PANEL_BIND_IP` por la dirección de una interfaz confiable. No lo publiques
directamente en Internet.

**Seguridad:** el montaje de `/var/run/docker.sock` permite que el panel cree y
administre contenedores y equivale, en la práctica, a conceder control
administrativo sobre el host. Usa esta configuración solo con una cuenta
administradora de confianza y mantén el acceso al panel restringido. No montes
el socket en paneles expuestos a usuarios no confiables.

### Instalar desde el menú de CasaOS

El workflow [Publish CasaOS container](./.github/workflows/publish-container.yml)
publica automáticamente en GitHub Container Registry una imagen multi-arquitectura
(`amd64` y `arm64`) al subir cambios a `main` o una etiqueta `v*`. Tras la
primera ejecución, abre **GitHub → Packages → host_servers → Package settings**
y cambia la visibilidad a **Public** para que CasaOS pueda descargarla sin
credenciales.

En CasaOS abre **App Store → Instalación personalizada** y completa el
formulario. Cada bloque de abajo tiene el botón de copiar de GitHub.

**Imagen Docker**

```text
ghcr.io/deny3012/host_servers
```

**Tag**

```text
latest
```

**Título**

```text
Minecraft Docker Manager
```

**URL del icono**

```text
https://raw.githubusercontent.com/deny3012/host_servers/main/casaos/icon.svg
```

**Web UI** — reemplaza `IP_DE_CASAOS` por la dirección a la que accedes a
CasaOS:

```text
http://IP_DE_CASAOS:3000/
```

Elige la red `bridge`. Para el puerto, escribe `3000` tanto en **Anfitrión**
como en **Contenedor**, y elige `TCP`:

```text
3000
```

**Volumen de datos** — pon cada ruta en su campo correspondiente:

Anfitrión:

```text
/DATA/AppData/host_servers
```

Contenedor:

```text
/app/data
```

**Socket Docker** — añade otro volumen:

Anfitrión y contenedor (la misma ruta en ambos campos):

```text
/var/run/docker.sock
```

Este montaje es obligatorio y debe quedar en modo lectura/escritura. Sin él,
el panel no puede administrar Docker, sin importar cómo se haya instalado. Los
archivos Compose del proyecto incluyen el montaje y fallan durante el inicio si
el socket no existe en el host, en vez de crear una carpeta vacía por error.

**Variables de entorno** — añade cada línea como un par Clave/Valor:

```text
HOST=0.0.0.0
PORT=3000
DATA_DIR=/app/data
```

**Política de reinicio**

```text
unless-stopped
```

**Nombre del contenedor**

```text
minecraft-docker-manager
```

Deja **Privileged**, dispositivos, capacidades y comando adicional sin
configurar. El montaje del socket Docker ya otorga al panel control
administrativo práctico sobre el host. La primera vez, consulta los logs del
contenedor para obtener el token de registro de un solo uso.

Este formulario publica HTTP en la red local: úsalo solo en una LAN de
confianza y no reenvíes el puerto `3000` desde el router. Para acceso remoto,
usa un túnel SSH o un proxy inverso HTTPS de confianza. En ese caso configura
`TRUST_PROXY=1` únicamente si el proxy sobrescribe `X-Forwarded-Proto` y bloquea
el acceso directo al puerto HTTP. El archivo
[`compose.casaos.yaml`](./compose.casaos.yaml) ofrece la misma imagen con el
puerto limitado a `127.0.0.1`.

### Abrir el panel desde otro PC por SSH

Por seguridad, el panel escucha en `127.0.0.1` de la laptop Debian. Para verlo
desde tu PC, deja el panel ejecutándose en Debian y, en una terminal de tu PC
(no dentro de la sesión SSH ya abierta), crea un túnel:

```sh
ssh -N -L 3000:127.0.0.1:3000 usuario@IP_DEBIAN
```

Sustituye `usuario` por tu usuario de Debian y `IP_DEBIAN` por la dirección de
la laptop que usas para conectarte por SSH. Mantén esa terminal abierta y visita
[http://127.0.0.1:3000](http://127.0.0.1:3000) en el navegador de tu PC. Si el
puerto local 3000 ya está ocupado, usa por ejemplo
`ssh -N -L 8080:127.0.0.1:3000 usuario@IP_DEBIAN` y abre
[http://127.0.0.1:8080](http://127.0.0.1:8080). El túnel evita exponer el panel
directamente a la red.

### Acceso remoto mediante ZeroTier

Esta máquina tiene una interfaz ZeroTier (`ztfl6coupr`) con la dirección
`10.208.130.109`. Para acceder desde otro lugar sin publicar el panel en
Internet, instala ZeroTier en el otro dispositivo y autorízalo en la misma red
privada. Inicia el panel enlazándolo solo a la dirección de ZeroTier:

```sh
HOST=10.208.130.109 PORT=3000 npm start
```

En el navegador del otro dispositivo abre
[http://10.208.130.109:3000](http://10.208.130.109:3000) e inicia sesión. Si
la dirección ZeroTier de esta máquina cambia, reemplaza `10.208.130.109` por la
dirección que muestre `ip a` en la interfaz `zt...`. Reinicia el proceso del
panel con este comando si ya estaba ejecutándose: `HOST` se aplica al arrancar.
No hace falta abrir ni redirigir el puerto en el router. No uses
`HOST=0.0.0.0` para este caso: eso expondría el panel también por las demás
interfaces de red.

### Acceso desde el PC conectado por Ethernet

Si la laptop host tiene `192.168.2.1` en la interfaz Ethernet y el PC tiene
`192.168.2.2`, inicia el panel enlazándolo a la dirección Ethernet de la laptop:

```sh
HOST=192.168.2.1 PORT=3000 npm start
```

En el PC abre [http://192.168.2.1:3000](http://192.168.2.1:3000). No necesitas
instalar ZeroTier en el PC para esta conexión directa por cable. Si no conecta,
comprueba que el PC puede alcanzar `192.168.2.1` y que el cortafuegos de Debian
permite conexiones TCP entrantes al puerto `3000` desde la interfaz Ethernet.

`HOST` acepta una sola dirección por proceso: usa `192.168.2.1` para el cable
o `10.208.130.109` para ZeroTier, según la ruta que necesites. Reinicia el panel
al cambiarla. No uses `HOST=0.0.0.0` como atajo, porque también lo expondría por
Wi-Fi y las demás interfaces.

Las cuentas se guardan como hashes scrypt con sal en `data/users.json`; el
archivo tiene permisos privados (`0600` en sistemas compatibles) y no contiene
las contraseñas en texto plano. Solo se permiten cinco intentos de registro
por dirección cada 15 minutos. Las credenciales antiguas de `data/admin.json`
o `data/auth.json` se conservan solo si pertenecen a `deny`; una variable
`ADMIN_PASSWORD` se migra como contraseña de `deny`. El archivo `admin.json` en
texto plano se elimina tras migrarse correctamente.

La sesión se guarda en una cookie `HttpOnly` y `SameSite=Strict`, expira a las
12 horas y las operaciones de escritura solo aceptan solicitudes del mismo
origen. Tras cinco intentos incorrectos desde una dirección se bloquean nuevos
intentos durante 15 minutos. Usa HTTPS antes de permitir el acceso desde una
red no confiable; el panel no configura TLS por sí mismo. Si lo ejecutas detrás
de un proxy inverso HTTPS de confianza, configura `TRUST_PROXY=1` y asegúrate
de que el proxy sobrescribe `X-Forwarded-Proto`; no actives esa opción si se
puede acceder directamente al puerto del panel.

El panel crea contenedores con la imagen `itzg/minecraft-server`, configura el
puerto elegido tanto en Minecraft como en el puerto publicado por Docker, y
guarda el mundo en un volumen Docker persistente. Al crear el servidor puedes
elegir TCP, UDP o ambos para el puerto del juego. Para conectar al servidor usa
la IP del host y el puerto elegido en el formulario, por ejemplo
`192.168.2.1:25570`. Esta configuración se aplica a servidores creados con esta
versión del panel; los contenedores que ya existían conservan sus puertos
actuales. Al eliminar un servidor se elimina su contenedor y también su volumen
de datos; el panel pide confirmación antes de hacerlo.
Los servidores nuevos guardan `/data` en volúmenes Docker. Los servidores
existentes conservan su almacenamiento actual.

También puedes elegir variantes Eclipse Temurin para Ubuntu/Alpine y GraalVM para
Java 8, 17, 21, 24 y 25 al crear el servidor.
La variante seleccionada se conserva al actualizar
la versión de Minecraft. En el catálogo de Modrinth puedes marcar varios mods o
plugins y pulsar **Instalar seleccionados** para procesarlos en secuencia.

Los servidores nuevos tienen límites Docker de RAM y CPU. **Heap Java** es la
memoria configurada para la JVM; el límite de RAM del contenedor debe dejar al
menos 1 GB adicional para el resto del proceso.

## Administración

Desde **Administrar** en una tarjeta puedes:

- Ver los últimos logs y seguir la consola del servidor en vivo; enviar comandos
  de Minecraft cuando el servidor está en ejecución.
- Consultar jugadores en línea, lista blanca, operadores y baneados. Añadir o
  retirar nombres de la lista blanca, dar/quitar operador y banear o desbanear.
- Editar dificultad, modo de juego, límite de jugadores, MOTD, PvP, modo en
  línea, vuelo, protección de aparición y distancias de visión/simulación.
  Guardar estas propiedades recrea el contenedor conservando el volumen del
  mundo y el estado iniciado/detenido.
- Agregar, cambiar o quitar puertos publicados del host al contenedor y elegir
  TCP, UDP o ambos para cada publicación. Guardar reinicia el contenedor Docker
  y deja Minecraft iniciado.
- Crear puntos de restauración manuales y restaurarlos. Cada punto es un archivo
  `.tar.gz` independiente del sistema de archivos. La restauración pide
  confirmación, detiene el servidor y guarda primero una copia de recuperación.
  El panel espera a que RCON responda después de restaurar; si falla, recupera
  los datos anteriores y vuelve a iniciar el servidor.
- Descargar o borrar puntos, elegir entre 1 y 90 copias automáticas y subir
  un archivo `.tar.gz` descargado para importarlo y restaurarlo después.
- Ver uso de CPU, RAM, red, disco, procesos y recursos del host; cambiar los
  límites de CPU/RAM del contenedor en ejecución.
- Actualizar el software o la versión de Minecraft. Antes de cambiarla se crea
  un punto de restauración; si el servidor no vuelve a responder, el panel
  restaura los datos previos.
- Explorar `/data`, abrir carpetas, subir archivos de hasta 512 MB, descargarlos
  y borrarlos. Las copias descargadas exportan el directorio completo de datos.
- Programar un reinicio diario según la hora local del proceso del panel.
  **Alertas** muestra caídas, reinicios programados y fallos de copias.
- Subir uno o varios archivos `.jar` a la vez y eliminarlos en **Mods** para Fabric o Forge, o en
  **Plugins** para Paper. Los archivos quedan en el volumen persistente del
  servidor; reinícialo para que el cargador los aplique. Se aceptan archivos
  JAR de hasta 100 MB. Usa solo mods/plugins compatibles con el software y la
  versión de Minecraft del servidor.
- Editar archivos de texto de mods en **Config. mods** para servidores Fabric y
  Forge. El editor muestra archivos dentro de `config/` (JSON, TOML, CFG,
  properties, YAML, INI y formatos de texto comunes), convierte valores simples
  en controles visuales y mantiene una vista del archivo para estructuras
  avanzadas. Admite hasta 256 KB por archivo; guarda en el volumen persistente y
  requiere reiniciar para aplicar los cambios.
- Buscar en Modrinth por texto, categoría, popularidad, fecha y proyectos de
  código abierto, con umbral de descargas y paginación de hasta 100 proyectos
  por página. Al abrir el catálogo se listan proyectos para el cargador y la
  versión del servidor; escribir en el campo busca por texto y los filtros
  actualizan los resultados. El catálogo incluye proyectos cuya metadata de
  entorno no está especificada; antes de instalar, se comprueban la versión de
  Minecraft, el cargador y la compatibilidad del proyecto con servidores. Se
  muestran los iconos publicados por cada proyecto. Cada proyecto enlaza a su
  página de Modrinth. Si solo hay una versión compatible, se instala directamente;
  si hay varias, puedes elegir entre las versiones estables, beta y alpha
  compatibles con ese servidor.
  La opción **Instalar automáticamente las dependencias obligatorias** descarga
  también las dependencias requeridas compatibles, incluidas sus dependencias
  transitivas; las opcionales se omiten y las dependencias externas sin proyecto
  Modrinth se notifican para instalación manual. Se verifican los SHA-512 y se
  prepara el conjunto completo antes de copiarlo al servidor; archivos con el
  mismo nombre no se sobrescriben.
- En **Mods/Plugins → Verificar versiones**, comprobar los JAR instalados por su
  huella SHA-512 con Modrinth y ver si existe una versión estable compatible
  con el cargador y Minecraft del servidor. Los archivos identificados con una
  actualización disponible se pueden actualizar individualmente; reinicia el
  servidor para cargar el JAR nuevo. Los JAR que no estén publicados en
  Modrinth se muestran como no identificados.
- En servidores **Fabric**, ejecutar el instalador CLI oficial en un contenedor
  temporal. Al aplicar el resultado, el panel transfiere los archivos del
  cargador al servidor y conserva su mundo.

RCON se usa dentro del contenedor para consola y gestión de jugadores; no se
publica el puerto RCON en el host.

## Instalador CLI Fabric

En un servidor creado con software Fabric, abre **Administrar → Instalador
Fabric**. El panel muestra la versión de Minecraft configurada y permite
especificar una versión del cargador; si se deja vacía, el instalador usa la
última. **Instalar Fabric** ejecuta el modo CLI oficial con `server`, escribe
los archivos en `/workspace` y descarga el servidor Minecraft correspondiente.
La salida del proceso aparece en el panel. Al terminar correctamente, pulsa
**Aplicar Fabric al servidor**: el contenedor de juego pasa a usar el lanzador
generado por Fabric y se reinicia si estaba iniciado. **Cancelar instalación**
descarta el volumen temporal sin tocar el mundo.

El instalador corre con límites de memoria/CPU en un contenedor separado, sin
acceso al socket de Docker ni puertos publicados. La imagen auxiliar se
construye en el primer uso, por lo que Docker necesita acceso a Internet para
descargar la imagen base y los paquetes. Fabric dispone de este instalador CLI;
Forge se instala al crear el servidor mediante la imagen de Minecraft. NeoForge
aún no está integrado. Cada servidor usa un solo software: Fabric o Forge para
mods, Paper para plugins, o Vanilla sin mods/plugins; no se instala una
combinación híbrida en un mismo servidor.
La búsqueda de Mods/Plugins usa la API pública de Modrinth y requiere que el
panel pueda acceder a Internet. Si la versión de Minecraft del servidor es
`LATEST`, se usa la última versión estable publicada en Modrinth para filtrar
los resultados.

## Copias de seguridad

El panel intenta crear una copia automática diaria a partir de las 03:00 (hora
local del proceso) y conserva las últimas 7 copias automáticas por servidor de
forma predeterminada. La retención se puede cambiar entre 1 y 90 desde el panel.
Si el panel no estaba funcionando a esa hora, lo intenta al volver a iniciarse
ese día. El proceso del panel debe seguir en ejecución para que se cumpla la
programación; no se instala un servicio externo. Antes de crear cada punto se
sincroniza el guardado de Minecraft y se archiva `/data` en formato `.tar.gz`.
Cada punto ocupa espacio según el tamaño comprimido del mundo; la retención
automática ayuda a limitar el uso de disco.

Los puntos de restauración permiten volver a una versión anterior y hacer
rollback automático si una restauración o actualización deja Minecraft sin
arrancar. Son archivos completos, no snapshots del sistema de archivos, y no
protegen contra la pérdida o corrupción del disco que los contiene. Para
mantener otra copia fuera del host, monta un destino externo (por ejemplo,
NFS/SMB o un volumen montado por una herramienta de almacenamiento) y arranca el
panel con `BACKUP_REMOTE_DIR`:

```sh
BACKUP_REMOTE_DIR=/mnt/backup-minecraft npm start
```

El panel exporta los puntos de restauración a una carpeta por servidor en ese
destino. Si falla la exportación, crea una alerta en el panel. El destino debe
estar montado antes de iniciar el proceso; el panel no crea la conexión NFS/SMB
ni configura credenciales de S3.

Los archivos y la configuración adicional se guardan bajo `data/` en la raíz
del proyecto. Define `DATA_DIR` para elegir otra ubicación persistente. Los
puntos manuales y las copias de seguridad previas a una restauración no se
limitan a siete; se eliminan junto con los datos locales del servidor al borrar
este desde el panel. Asegúrate de tener espacio suficiente en disco.

## Cuentas y permisos

`deny` sigue siendo la cuenta propietaria. Desde **Usuarios** puede crear
cuentas con rol **Administrador**, **Operador** o **Solo lectura**, asignadas a
servidores concretos. Operadores pueden administrar los servidores asignados;
solo administradores pueden borrar servidores, importar/restaurar copias,
actualizar Minecraft o administrar cuentas. Las sesiones
se revocan al eliminar una cuenta.

> **Seguridad:** quien acceda al panel puede controlar los contenedores Minecraft gestionados por él y borrar sus datos. Por eso se enlaza solo a `127.0.0.1` por defecto. La contraseña protege el panel, pero no reemplaza HTTPS ni un proxy/firewall apropiado para el acceso desde Internet.

## Pruebas

```sh
npm test
```
