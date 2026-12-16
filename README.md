<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="build/logo-dark.svg">
    <img src="build/logo.svg" alt="Revex" width="360">
  </picture>
</p>

# RevexDBStudio

Gestor de bases de datos de escritorio al estilo de DataGrip, hecho con Electron.

**Motores:** PostgreSQL · MySQL / MariaDB · SQL Server · Oracle · SQLite · ClickHouse · MongoDB · Redis

## Instalación y uso (desde el código)

Requisitos: [Node.js](https://nodejs.org) 18 o superior y [Git](https://git-scm.com). **No hace falta Visual Studio, Xcode ni Python**: los módulos nativos (SQLite, Oracle) ya traen binarios para Windows, Mac y Linux, y el archivo `.npmrc` evita que npm intente compilarlos.

```bash
git clone https://github.com/santiago0128/RevexDBStudio.git
cd RevexDBStudio
npm install
npm start
```

La primera vez, `npm start` descarga Electron (unos 100 MB) y luego abre la aplicación.

### Generar los ejecutables

| Comando | Qué genera (en la carpeta `dist/`) |
|---|---|
| `npm run dist:win` | Instalador `.exe` y versión portable de Windows |
| `npm run dist:win:firmado` | Lo mismo, firmando el `.exe` (ver «Firma digital») |
| `npm run dist:mac` | App para Mac (desde una Mac, o desde Linux para firmar después) |
| `npm run dist:linux` | AppImage para Linux |

Copia solo el comando, sin texto adicional: en Windows, lo que va después de `#` no es un comentario y se le pasaría al programa.

### Si `npm install` falla en Windows

- **`gyp ERR! find VS` o `Could not find any Visual Studio`**: tienes una copia del código anterior a la 1.5.0, sin el archivo `.npmrc`. Actualiza con `git pull` (o vuelve a clonar) y repite la instalación limpia de abajo.
- **`EBUSY: resource busy or locked`**: algún programa tiene abierta la carpeta `node_modules` (RevexDBStudio, VS Code, una terminal en esa carpeta, OneDrive o el antivirus). Ciérralo y vuelve a intentarlo.
- **`Cannot find module ...electron-builder\cli.js`**: la instalación anterior quedó a medias. Haz la instalación limpia:

```bat
rmdir /s /q node_modules
npm install
```

## Funciones

### Conexiones
- Varias conexiones a la vez, de cualquier motor, con color propio.
- **Modo de protección** por conexión:
  - *Confirmar cambios*: pide confirmación antes de ejecutar INSERT, UPDATE, DELETE, DROP, ALTER…
  - *Solo lectura*: bloquea cualquier modificación. En PostgreSQL, MySQL, Oracle, ClickHouse y SQLite la sesión también se abre en modo solo lectura en el servidor, como segunda barrera.
- **Túnel SSH** con contraseña o clave privada (con frase de paso opcional).
- MongoDB acepta URI completa (`mongodb+srv://…`). SQL Server acepta `servidor\INSTANCIA`.
- Contraseñas (de la base de datos y de SSH) cifradas con el almacén seguro del sistema operativo.

### Consola
- Editor Monaco (el de VS Code), con autocompletado de tablas, columnas (también por alias), rutinas, palabras clave y funciones.
- `Ctrl+Enter` ejecuta la sentencia bajo el cursor o la selección; `Ctrl+Shift+Enter`, el script completo.
- **Detener** cancela la consulta en curso (PostgreSQL, MySQL/MariaDB, SQL Server, Oracle y ClickHouse).
- **Formatear SQL** con `Ctrl+Alt+L` (según el dialecto de cada motor).
- **Parámetros**: escribe `WHERE id = :id` y la app pide el valor antes de ejecutar (recuerda los últimos valores).
- **Plan de ejecución** (`Ctrl+Shift+E`): árbol visual con costo, filas estimadas y reales, tiempo, y avisos de recorridos completos o estimaciones desviadas. En PostgreSQL y MySQL/MariaDB se puede ejecutar con ANALYZE para ver tiempos reales.
- **Consultas guardadas** (`Ctrl+S`), organizadas en carpetas y asociadas o no a una conexión.
- Historial con búsqueda.
- MongoDB: sintaxis de mongosh (`db.clientes.find({...}).sort({...}).limit(20)`, `aggregate`, `insertOne`, `show collections`, `use otra_base`…).
- Redis: un comando por línea (`GET clave`, `HGETALL usuario:1`, `SCAN 0 MATCH sesion:*`…).

### Explorador y estructura
- Árbol: esquemas → tablas, vistas, rutinas → columnas, índices, claves foráneas. En Redis, las claves con su tipo; en MongoDB, colecciones y campos detectados.
- **Ver DDL** de tablas, vistas y rutinas.
- **Diseñador de tablas**: crear tablas o modificar las existentes (añadir, renombrar, borrar y cambiar columnas; índices; claves foráneas en tablas nuevas) viendo el SQL antes de ejecutarlo.
- **Diagrama entidad-relación** automático: arrastrar tablas, zoom, ver solo claves, buscar, exportar a SVG o PNG.
- **Buscador global** (`Ctrl+P`) de tablas, columnas y rutinas en todas las conexiones abiertas.
- **Comparar esquemas** (por ejemplo desarrollo contra producción, incluso entre motores distintos): lista de diferencias y script para igualar el destino. Los borrados salen comentados por seguridad.

### Datos
- Grilla virtualizada y editable, con cambios pendientes que se aplican en una transacción (`Ctrl+S`).
- **Seguir claves foráneas**: `Ctrl+clic` en una celda con FK abre la fila relacionada.
- Filtros `WHERE` / `ORDER BY` (en MongoDB, filtro y orden en JSON) y filtrar por el valor de una celda.
- Edición también en MongoDB (por `_id`) y en Redis (strings, hashes, listas, sets y sorted sets).
- **Importar CSV, TSV, Excel u ODS** a una tabla existente o nueva, con tipos deducidos, emparejamiento de columnas y conversión de coma decimal.
- **Exportar** a CSV, TSV, JSON, SQL INSERT o Markdown.
- **Gráficas rápidas** desde cualquier resultado: barras, líneas, área, torta, dona y dispersión, con agrupación y orden. Se pueden guardar en PNG.

### Novedades de la versión 1.5
- **Asistente de IA con tu suscripción, sin clave de API**: en Ajustes → Asistente de IA elige «Claude Code» (plan Pro, Max, Team o Enterprise de Claude) o «Codex» (ChatGPT Plus, Business o Enterprise). La app usa la herramienta oficial de terminal que tienes instalada y con sesión iniciada; nunca ve ni guarda tus credenciales. Botón «Comprobar conexión» para verificar la instalación y la sesión.
  - Claude Code: `curl -fsSL https://claude.ai/install.sh | bash` y después `claude` para iniciar sesión.
  - Codex: `npm i -g @openai/codex` y después `codex login`.
- **Relaciones deducidas por el nombre**: en bases sin FOREIGN KEY declaradas (habitual en MySQL), columnas como `customer_id` muestran la flecha **→** hacia la tabla `customer`/`customers` por su `id`.
- Las consultas con el nombre de la tabla entre comillas (`` `tabla` `` o `"tabla"`) ya se reconocen para editar el resultado y seguir relaciones.
- **Barra de la consola más limpia**: grupos claros, conexión y base en un solo control, auto-commit como interruptor y el tiempo de ejecución en la cabecera de resultados.

### Novedades de la versión 1.4
- **Diseño nuevo con identidad propia**: paleta «tinta» con acento iris, tipografías Instrument Sans y JetBrains Mono incluidas en la app (se ven igual en Windows y Mac), pestañas y botones rediseñados y una pantalla de inicio con tus conexiones.
- **Asistente de IA en panel lateral** (botón «Asistente» o Ctrl/⌘+I): conversación por consola, modos Escribir SQL / Explicar / Optimizar, sugerencias a partir de tus tablas, SQL con colores y botones para insertarlo, ejecutarlo o copiarlo. Recuerda el contexto para preguntas de seguimiento.
- **Ir al registro relacionado** con la flecha **→** de las columnas con clave foránea.

### Novedades de la versión 1.3.1
- **Ir al registro relacionado**: las columnas con clave foránea muestran una flecha **→** en cada celda. Al pulsarla se abre la tabla destino filtrada por ese registro. Funciona en las tablas y en los resultados de consultas a una sola tabla (también con Ctrl/⌘+clic en la celda).

### Novedades de la versión 1.3
- **Editar más registros**: las tablas sin clave primaria también se editan (cada fila se identifica por todos sus valores; si hay filas idénticas, el cambio se rechaza sin guardar nada). Los resultados de una consulta a una sola tabla se editan igual que la tabla; si falta la clave primaria en el SELECT, un enlace la añade y vuelve a ejecutar. Cuando un resultado no se puede editar, el pie dice por qué.
- **Esquema por consola**: el selector «Esquema» de la consola hace que `SELECT * FROM clientes` busque la tabla en ese esquema, sin escribirlo delante. También lo usan el autocompletado, ir a la tabla y el plan de ejecución. «Nueva consola» sobre un esquema del árbol ya la abre en ese esquema. PostgreSQL, MySQL/MariaDB, Oracle, ClickHouse y MongoDB (base de datos). SQL Server no permite cambiar el esquema por defecto de la sesión.
- **Ejecutar en bucle** (botón «↻ Bucle» o menú Consulta): repite la sentencia o el script hasta un **máximo obligatorio** de veces, con pausa opcional. Se detiene antes si hay un error, si pulsas Detener o, si lo marcas, cuando ya no afecta ni devuelve filas (borrados por lotes). Al terminar muestra un resumen por repetición.
- **Más rápida y ligera**: Electron 45 (corrige la lentitud de las apps Electron en macOS 26 Tahoe), arranque en la mitad de tiempo, bibliotecas que se cargan solo al usarse y un paquete un 20 % más pequeño.
- **Mac**: barra de título integrada, atajos con ⌘ ⇧ ⌥ y menús en español.

### Herramientas (versión 1.2)
- **Plantillas de código**: escribe `sel`, `ins`, `upd`, `join`, `gb`, `dup`, `cte`… y pulsa `Tab`. Crea las tuyas en Ajustes.
- **Errores marcados en el editor**: la parte con el error queda subrayada en rojo.
- **Ir a la tabla**: `Ctrl+clic`, `F4` o `Ctrl+B` sobre el nombre de una tabla en la consola.
- **Resultados fijados**: la chincheta de una pestaña de resultado la conserva al volver a ejecutar.
- **Vista de formulario**: una fila en vertical, editable, con `Alt+←/→` para moverse.
- **Comparar datos** de dos tablas (incluso entre motores distintos) y generar o aplicar el script de sincronización.
- **Copiar una tabla a otra conexión**, adaptando los tipos al motor de destino.
- **Generar datos de prueba** realistas que respetan las claves foráneas.
- **Monitor de sesiones** con actualización automática: cancelar consultas o terminar sesiones.
- **Tamaño de tablas e índices** con barras y aviso de índices sin uso.
- **Usuarios y permisos**: ver permisos, otorgar o quitar, y plantillas para crear usuarios.
- **Respaldar y restaurar** (pg_dump / mysqldump si están instalados; si no, un script SQL propio. SQLite: copia completa del archivo; MongoDB: JSON).
- **Proyectos**: abre una carpeta con tus scripts `.sql` (pestaña «Proyecto» del panel lateral); `Ctrl+S` guarda el archivo.
- **Exportar e importar conexiones** (sin contraseñas) para compartirlas con el equipo.
- **Bloqueo con PIN** al abrir la app y tras un tiempo de inactividad (`Ctrl+L` bloquea al instante).
- **Registro de auditoría** de lo ejecutado en conexiones protegidas (o con la auditoría activada), con exportación a CSV.
- **Asistente de IA** (`Ctrl+I`): escribe SQL a partir de una petición en lenguaje natural, explica u optimiza la consulta. Funciona con Claude (Anthropic) o cualquier API compatible con OpenAI, incluido Ollama en local. Solo se envía la estructura del esquema, nunca los datos de las tablas. La clave se guarda cifrada.

### Experiencia
- Tema oscuro y claro, tamaño de letra del editor y de la grilla, límites de filas.
- Actualizaciones automáticas (ver abajo).

## Atajos de teclado

| Atajo | Acción |
| --- | --- |
| `Ctrl+Shift+N` | Nueva conexión |
| `Ctrl+T` | Nueva consola |
| `Ctrl+W` | Cerrar pestaña |
| `Ctrl+Enter` / `Ctrl+Shift+Enter` | Ejecutar sentencia / script |
| `Ctrl+Shift+E` | Plan de ejecución |
| `Ctrl+Alt+L` | Formatear SQL |
| `Ctrl+S` | Guardar consulta (consola) / enviar cambios (tabla) |
| `Ctrl+P` | Buscador global |
| `Ctrl+E` / `Ctrl+Shift+S` | Historial / consultas guardadas |
| `Ctrl+,` | Ajustes |
| `Ctrl+clic` | Abrir la fila relacionada (clave foránea) / la tabla bajo el cursor (consola) |
| `F4` / `Ctrl+B` | Ir a la tabla bajo el cursor |
| `Ctrl+I` | Asistente de IA |
| `Ctrl+L` | Bloquear la app (si hay PIN) |
| `Tab` | Expandir una plantilla de código |

## macOS

Hay dos versiones: **arm64** para Mac con chip Apple (M1, M2, M3, M4…) e **x64** para Mac con Intel. Requiere macOS 13 (Ventura) o posterior.

1. Descomprime el `.zip` (doble clic) y arrastra **RevexDBStudio.app** a la carpeta **Aplicaciones**.
2. La primera vez macOS avisa de que no puede verificar al desarrollador, porque la app no está firmada con un certificado de Apple. Para abrirla:
   - Clic derecho sobre la app → **Abrir** → **Abrir**; o
   - Intenta abrirla, ve a **Ajustes del Sistema → Privacidad y seguridad** y pulsa **Abrir igualmente**.
   Solo hace falta la primera vez.
3. Si aun así dice que la app «está dañada», ejecuta en Terminal: `xattr -cr /Applications/RevexDBStudio.app`

En Mac las actualizaciones no se instalan solas (macOS no lo permite sin la firma de Apple): la app avisa cuando hay versión nueva y abre la página de descarga. Para el aviso, sube `latest-mac.yml` junto a los `.zip` en la URL de actualizaciones.

Compilar para Mac: `npm run dist:mac`. Desde Linux se genera la app sin firmar; después se firma en modo ad hoc con `rcodesign sign RevexDBStudio.app` (desde un Mac: `codesign --force --deep -s - RevexDBStudio.app`). Para quitar el aviso de macOS hace falta una cuenta de Apple Developer (99 USD/año), firmar con «Developer ID Application» y notarizar.

## Descargas

Las versiones compiladas están en **[Releases](https://github.com/santiago0128/RevexDBStudio/releases/latest)**:

| Sistema | Archivo |
|---|---|
| Windows (instalador) | `RevexDBStudio-Setup-X.Y.Z.exe` |
| Windows (portable, sin instalar) | `RevexDBStudio-Portable-X.Y.Z.exe` |
| Mac con chip Apple (M1–M4) | `RevexDBStudio-X.Y.Z-mac-arm64.zip` |
| Mac con Intel | `RevexDBStudio-X.Y.Z-mac-x64.zip` |

Windows puede mostrar el aviso de SmartScreen y macOS el de «desarrollador no verificado» porque las apps no están firmadas con un certificado comercial (ver más abajo).

## Actualizaciones automáticas

La app busca versiones nuevas en los Releases de este repositorio (`latest.yml` para Windows y `latest-mac.yml` para Mac). En **Ajustes → Actualizaciones automáticas** se puede poner otra URL.

Para publicar una versión nueva:
1. Sube el `version` en `package.json`.
2. Compila: `npm run dist:win` y `npm run dist:mac`.
3. Crea un Release en GitHub con la etiqueta `vX.Y.Z` y adjunta los instaladores, **`latest.yml`** y **`latest-mac.yml`**. Márcalo como «latest».

El instalador de Windows descarga la versión nueva sola y la instala al cerrar. En Mac (sin firma de Apple) la app avisa y abre la página de descarga. La versión portable de Windows no se actualiza sola.

## Firma digital (para quitar el aviso de SmartScreen)

Necesitas un certificado de firma de código (OV o EV) de una autoridad como DigiCert, Sectigo o SSL.com. Con el archivo `.pfx`, en Windows:

```powershell
$env:CSC_LINK = "C:\ruta\certificado.pfx"
$env:CSC_KEY_PASSWORD = "contraseña-del-certificado"
npm run dist:win:firmado
```

Los certificados EV dan reputación inmediata ante SmartScreen; los OV la ganan con el tiempo y las descargas.

## Estructura

```
main.js                     Proceso principal (ventana, menú, IPC, actualizaciones)
preload.js                  Puente seguro entre la interfaz y el proceso principal
src/db/                     Un driver por motor + base común y gestor de conexiones (SSH, modos)
src/shared/sqlsplit.js      Divisor de sentencias y clasificador de solo lectura
src/shared/ddlgen.js        Generación de DDL: crear/modificar tablas, comparar esquemas
src/importer.js             Lectura de CSV / Excel / ODS
src/export.js               Formatos de exportación
src/store.js                Conexiones, historial, consultas guardadas, ajustes, auditoría, PIN y secretos
src/admin.js                Sesiones, tamaños, usuarios y permisos por motor
src/datatools.js            Comparar y copiar datos, datos de prueba, respaldos y restauración
src/ai.js                   Asistente de IA
renderer/                   Interfaz (app.js, grid.js y features/)
build/                      Icono, script afterPack y módulo SQLite para Windows
```

Los datos de la app se guardan en `%APPDATA%\RevexDBStudio` (Windows), `~/Library/Application Support/RevexDBStudio` (macOS) o `~/.config/RevexDBStudio` (Linux).

## Limitaciones conocidas

- MongoDB y Redis no permiten cancelar una consulta en curso. En SQLite la consulta se ejecuta en un hilo aparte: «Detener» la abandona al instante.
- La comparación de datos lee hasta 200.000 filas por tabla.
- El monitor de sesiones, el de usuarios y el de tamaños no están disponibles en todas sus partes para todos los motores (por ejemplo, SQLite no tiene sesiones ni usuarios).
- SQLite no permite cambiar el tipo de una columna existente (el diseñador lo avisa).
- ClickHouse se abre en solo lectura en la grilla (no tiene UPDATE por fila).
- Las transacciones de MongoDB requieren replica set: allí los cambios de la grilla se aplican en orden, sin transacción.
- Columnas binarias (BLOB, bytea, varbinary): se muestran en hexadecimal y no se editan desde la grilla.
