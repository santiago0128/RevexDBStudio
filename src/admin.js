'use strict';
/*
 * Administración: sesiones activas, tamaño de tablas e índices, usuarios y permisos.
 * Cada función recibe un driver ya conectado y devuelve tablas {columns, rows} listas para mostrar.
 */
const { ser } = require('./db/base');

const table = (columns, rows) => ({ columns, rows: rows.map((r) => r.map(ser)) });
const objRows = (list, keys) => list.map((o) => keys.map((k) => o[k]));

/* ===================== Sesiones ===================== */
async function sessions(d) {
  switch (d.dialect) {
    case 'postgres': {
      const r = await d.q(`select pid, usename as usuario, datname as base, application_name as aplicacion, client_addr::text as cliente,
          state as estado, case when state = 'active' then round(extract(epoch from now() - query_start) * 1000) end as ms,
          wait_event_type as espera, left(query, 400) as consulta
        from pg_stat_activity where pid <> pg_backend_pid() and backend_type = 'client backend'
        order by (state = 'active') desc, query_start nulls last`);
      const cols = ['pid', 'usuario', 'base', 'aplicacion', 'cliente', 'estado', 'ms', 'espera', 'consulta'];
      return { ...table(cols, objRows(r, cols)), idIndex: 0, actions: ['cancel', 'kill'] };
    }
    case 'mysql': {
      const r = await d.q(`select id, user as usuario, host as cliente, db as base, command as comando, time * 1000 as ms,
          state as estado, left(info, 400) as consulta from information_schema.processlist
        where id <> connection_id() order by command <> 'Sleep' desc, time desc`);
      const cols = ['id', 'usuario', 'cliente', 'base', 'comando', 'ms', 'estado', 'consulta'];
      return { ...table(cols, objRows(r, cols)), idIndex: 0, actions: ['cancel', 'kill'] };
    }
    case 'mssql': {
      const r = await d.q(`select s.session_id as id, s.login_name as usuario, s.host_name as cliente, db_name(s.database_id) as base,
          s.program_name as aplicacion, coalesce(r.status, s.status) as estado, r.total_elapsed_time as ms, r.wait_type as espera,
          substring(t.text, 1, 400) as consulta
        from sys.dm_exec_sessions s
        left join sys.dm_exec_requests r on r.session_id = s.session_id
        outer apply sys.dm_exec_sql_text(r.sql_handle) t
        where s.is_user_process = 1 and s.session_id <> @@spid
        order by case when r.session_id is null then 1 else 0 end, r.total_elapsed_time desc`);
      const cols = ['id', 'usuario', 'cliente', 'base', 'aplicacion', 'estado', 'ms', 'espera', 'consulta'];
      return { ...table(cols, objRows(r, cols)), idIndex: 0, actions: ['kill'] };
    }
    case 'oracle': {
      const r = await d.q(`select s.sid || ',' || s.serial# as id, s.username as usuario, s.machine as cliente, s.program as aplicacion,
          s.status as estado, s.last_call_et * 1000 as ms, s.event as espera, substr(q.sql_text, 1, 400) as consulta
        from v$session s left join v$sql q on q.sql_id = s.sql_id and q.child_number = 0
        where s.type = 'USER' and s.sid <> sys_context('userenv', 'sid') order by s.status, s.last_call_et desc`);
      const cols = ['id', 'usuario', 'cliente', 'aplicacion', 'estado', 'ms', 'espera', 'consulta'];
      return { ...table(cols, objRows(r, cols)), idIndex: 0, actions: ['kill'] };
    }
    case 'clickhouse': {
      const r = await d.q(`select query_id as id, user as usuario, toString(address) as cliente, round(elapsed * 1000) as ms,
          read_rows as filas_leidas, formatReadableSize(memory_usage) as memoria, substring(query, 1, 400) as consulta
        from system.processes where query not like '%system.processes%' order by elapsed desc`);
      const cols = ['id', 'usuario', 'cliente', 'ms', 'filas_leidas', 'memoria', 'consulta'];
      return { ...table(cols, objRows(r, cols)), idIndex: 0, actions: ['kill'] };
    }
    case 'mongo': {
      const r = await d.client.db('admin').command({ currentOp: 1, $all: false });
      const rows = (r.inprog || []).filter((o) => o.op !== 'none' || o.active).map((o) => [
        o.opid, o.client || o.client_s || '', o.ns || '', o.op, o.active ? 'activa' : 'inactiva', o.microsecs_running != null ? Math.round(o.microsecs_running / 1000) : null,
        JSON.stringify(o.command || {}).slice(0, 400),
      ]);
      return { ...table(['opid', 'cliente', 'coleccion', 'operacion', 'estado', 'ms', 'comando'], rows), idIndex: 0, actions: ['kill'] };
    }
    case 'redis': {
      const txt = String(await d.cmd(['CLIENT', 'LIST']));
      const rows = txt.trim().split(/\r?\n/).filter(Boolean).map((line) => {
        const f = Object.fromEntries(line.split(' ').map((kv) => { const i = kv.indexOf('='); return [kv.slice(0, i), kv.slice(i + 1)]; }));
        return [f.id, f.addr, f.name || '', `db${f.db}`, Number(f.age) * 1000, Number(f.idle) * 1000, f.cmd];
      });
      return { ...table(['id', 'cliente', 'nombre', 'base', 'ms_conectado', 'ms_inactivo', 'ultimo_comando'], rows), idIndex: 0, actions: ['kill'] };
    }
    default:
      throw new Error('Este motor no tiene sesiones de servidor (SQLite es un archivo local).');
  }
}

async function killSession(d, id, action) {
  const n = String(id).replace(/[^\w,.-]/g, '');
  switch (d.dialect) {
    case 'postgres': await d.q(`select ${action === 'cancel' ? 'pg_cancel_backend' : 'pg_terminate_backend'}($1)`, [Number(n)]); break;
    case 'mysql': await d.q(`KILL ${action === 'cancel' ? 'QUERY ' : ''}${Number(n)}`); break;
    case 'mssql': await d.q(`KILL ${Number(n)}`); break;
    case 'oracle': await d.q(`ALTER SYSTEM KILL SESSION '${n}' IMMEDIATE`); break;
    case 'clickhouse': await d.client.command({ query: `KILL QUERY WHERE query_id = '${n}'` }); break;
    case 'mongo': await d.client.db('admin').command({ killOp: 1, op: Number(n) }); break;
    case 'redis': await d.cmd(['CLIENT', 'KILL', 'ID', n]); break;
    default: throw new Error('No soportado');
  }
  return true;
}

/* ===================== Tamaños ===================== */
async function sizes(d, schema) {
  let tables = [];
  let indexes = [];
  let note = '';
  switch (d.dialect) {
    case 'postgres':
      tables = (await d.q(`select c.relname as name, greatest(c.reltuples, 0)::bigint as rows, pg_table_size(c.oid) as data,
          pg_indexes_size(c.oid) as idx, pg_total_relation_size(c.oid) as total
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'm', 'p') and n.nspname = $1 order by total desc`, [schema])).map((r) => [r.name, Number(r.rows), Number(r.data), Number(r.idx), Number(r.total)]);
      indexes = (await d.q(`select s.indexrelname as name, s.relname as tabla, s.idx_scan as usos, pg_relation_size(s.indexrelid) as size,
          i.indisunique as unico, i.indisprimary as pk
        from pg_stat_user_indexes s join pg_index i on i.indexrelid = s.indexrelid
        where s.schemaname = $1 order by s.idx_scan, size desc`, [schema])).map((r) => [r.name, r.tabla, Number(r.usos), Number(r.size), r.pk ? 'clave primaria' : r.unico ? 'único' : '']);
      note = 'Uso de índices contado desde el último reinicio de estadísticas del servidor.';
      break;
    case 'mysql': {
      tables = (await d.q(`select table_name as name, table_rows as \`rows\`, data_length as data, index_length as idx, data_length + index_length as total
        from information_schema.tables where table_schema = ? and table_type = 'BASE TABLE' order by total desc`, [schema])).map((r) => [r.name, Number(r.rows), Number(r.data), Number(r.idx), Number(r.total)]);
      try {
        const unused = await d.q('select object_name as tabla, index_name as name from sys.schema_unused_indexes where object_schema = ?', [schema]);
        indexes = unused.map((r) => [r.name, r.tabla, 0, null, '']);
        note = 'Índices sin uso según sys.schema_unused_indexes.';
      } catch {
        const st = await d.q(`select index_name as name, table_name as tabla, sum(case when non_unique = 0 then 1 else 0 end) as uq
          from information_schema.statistics where table_schema = ? group by index_name, table_name order by table_name`, [schema]);
        indexes = st.map((r) => [r.name, r.tabla, null, null, r.name === 'PRIMARY' ? 'clave primaria' : Number(r.uq) ? 'único' : '']);
        note = 'Este servidor no expone estadísticas de uso de índices (esquema sys no disponible); se listan todos.';
      }
      break;
    }
    case 'mssql':
      tables = (await d.q(`select t.name as name,
          sum(case when p.index_id in (0, 1) then p.row_count else 0 end) as [rows],
          sum(case when p.index_id in (0, 1) then p.used_page_count else 0 end) * 8192 as data,
          sum(case when p.index_id > 1 then p.used_page_count else 0 end) * 8192 as idx,
          sum(p.used_page_count) * 8192 as total
        from sys.dm_db_partition_stats p join sys.tables t on t.object_id = p.object_id join sys.schemas s on s.schema_id = t.schema_id
        where s.name = @p1 group by t.name order by total desc`, [schema])).map((r) => [r.name, Number(r.rows), Number(r.data), Number(r.idx), Number(r.total)]);
      indexes = (await d.q(`select i.name as name, t.name as tabla,
          isnull(u.user_seeks + u.user_scans + u.user_lookups, 0) as usos, i.is_primary_key as pk, i.is_unique as uq
        from sys.indexes i join sys.tables t on t.object_id = i.object_id join sys.schemas s on s.schema_id = t.schema_id
        left join sys.dm_db_index_usage_stats u on u.object_id = i.object_id and u.index_id = i.index_id and u.database_id = db_id()
        where s.name = @p1 and i.name is not null order by usos`, [schema])).map((r) => [r.name, r.tabla, Number(r.usos), null, r.pk ? 'clave primaria' : r.uq ? 'único' : '']);
      note = 'Uso de índices desde el último reinicio de SQL Server.';
      break;
    case 'oracle':
      tables = (await d.q(`select t.table_name as name, t.num_rows as nrows,
          (select sum(bytes) from all_segments s where s.owner = t.owner and s.segment_name = t.table_name) as data,
          (select sum(s.bytes) from all_segments s join all_indexes i on i.owner = s.owner and i.index_name = s.segment_name where i.table_owner = t.owner and i.table_name = t.table_name) as idx
        from all_tables t where t.owner = :1 order by 3 desc nulls last`, [schema])).map((r) => [r.name, Number(r.nrows || 0), Number(r.data || 0), Number(r.idx || 0), Number(r.data || 0) + Number(r.idx || 0)]);
      note = 'Filas según las últimas estadísticas recogidas (DBMS_STATS).';
      break;
    case 'clickhouse':
      tables = (await d.q(`select table as name, sum(rows) as rows, sum(data_compressed_bytes) as data, 0 as idx, sum(bytes_on_disk) as total
        from system.parts where database = {p1:String} and active group by table order by total desc`, [schema])).map((r) => [r.name, Number(r.rows), Number(r.data), 0, Number(r.total)]);
      note = 'Tamaños comprimidos en disco (partes activas).';
      break;
    case 'sqlite': {
      try {
        const st = await d.q(`select name, sum(pgsize) as size from dbstat where aggregate = 0 group by name`).catch(() => d.q('select name, sum(pgsize) as size from dbstat group by name'));
        const sizeOf = new Map(st.map((r) => [r.name, Number(r.size)]));
        const objs = await d.q(`select name, type, tbl_name from ${d.quote(schema)}.sqlite_master where type in ('table', 'index') and name not like 'sqlite_%'`);
        for (const o of objs.filter((x) => x.type === 'table')) {
          const idx = objs.filter((x) => x.type === 'index' && x.tbl_name === o.name).reduce((a, x) => a + (sizeOf.get(x.name) || 0), 0);
          const cnt = (await d.q(`select count(*) as n from ${d.qname(schema, o.name)}`))[0].n;
          tables.push([o.name, Number(cnt), sizeOf.get(o.name) || 0, idx, (sizeOf.get(o.name) || 0) + idx]);
        }
        tables.sort((a, b) => b[4] - a[4]);
      } catch {
        const [pc] = await d.q('pragma page_count');
        const [ps] = await d.q('pragma page_size');
        note = `Tamaño total del archivo: ${Number(pc.page_count) * Number(ps.page_size)} bytes (esta compilación de SQLite no incluye dbstat para el detalle por tabla).`;
        for (const t of await d.listTables(schema)) tables.push([t, Number((await d.q(`select count(*) as n from ${d.qname(schema, t)}`))[0].n), null, null, null]);
      }
      break;
    }
    case 'mongo': {
      const db = d.client.db(schema);
      for (const name of await d.listTables(schema)) {
        try {
          const [st] = await db.collection(name).aggregate([{ $collStats: { storageStats: {} } }]).toArray();
          const s = st.storageStats;
          tables.push([name, s.count, s.storageSize, s.totalIndexSize, s.storageSize + s.totalIndexSize]);
        } catch { tables.push([name, await db.collection(name).estimatedDocumentCount(), null, null, null]); }
      }
      tables.sort((a, b) => (b[4] || 0) - (a[4] || 0));
      break;
    }
    case 'redis': {
      await d.use(schema);
      const keys = await d.scanKeys(schema, '*', 1000);
      for (const k of keys) {
        const mem = await d.cmd(['MEMORY', 'USAGE', k]).catch(() => null);
        tables.push([k, null, Number(mem) || null, null, Number(mem) || null]);
      }
      tables.sort((a, b) => (b[4] || 0) - (a[4] || 0));
      note = keys.length >= 1000 ? 'Muestra de 1.000 claves.' : '';
      break;
    }
    default: throw new Error('No soportado');
  }
  return { tables, indexes, note };
}

/* ===================== Usuarios y permisos ===================== */
async function users(d) {
  switch (d.dialect) {
    case 'postgres': {
      const r = await d.q(`select r.rolname as name, r.rolcanlogin as login, r.rolsuper as superuser, r.rolcreatedb as createdb,
          r.rolcreaterole as createrole, to_char(r.rolvaliduntil, 'YYYY-MM-DD') as valid_until,
          array_to_string(array(select b.rolname from pg_auth_members m join pg_roles b on b.oid = m.roleid where m.member = r.oid order by 1), ', ') as member_of
        from pg_roles r where r.rolname !~ '^pg_' order by r.rolcanlogin desc, 1`);
      return { columns: ['nombre', 'inicia sesión', 'superusuario', 'crea bases', 'crea roles', 'válido hasta', 'miembro de'], rows: objRows(r, ['name', 'login', 'superuser', 'createdb', 'createrole', 'valid_until', 'member_of']).map((x) => x.map(ser)) };
    }
    case 'mysql': {
      const r = await d.q("select user as name, host, account_locked as locked, password_expired as expired from mysql.user order by user")
        .catch(() => d.q("select user as name, host, '' as locked, '' as expired from mysql.user order by user"))
        .catch(async () => { const [x] = await d.q('select current_user() as u'); const [name, host] = String(x.u).split('@'); return [{ name, host, locked: '', expired: '' }]; });
      return { columns: ['nombre', 'host', 'bloqueado', 'contraseña vencida'], rows: objRows(r, ['name', 'host', 'locked', 'expired']).map((x) => x.map(ser)) };
    }
    case 'mssql': {
      const r = await d.q(`select p.name, p.type_desc as tipo, convert(varchar(10), p.create_date, 23) as creado,
          stuff((select ', ' + rp.name from sys.database_role_members m join sys.database_principals rp on rp.principal_id = m.role_principal_id
                 where m.member_principal_id = p.principal_id for xml path('')), 1, 2, '') as roles
        from sys.database_principals p where p.type in ('S', 'U', 'G', 'E', 'X', 'R') and p.name not like '##%' and p.name not in ('INFORMATION_SCHEMA', 'sys')
        order by case when p.type = 'R' then 1 else 0 end, p.name`);
      return { columns: ['nombre', 'tipo', 'creado', 'roles'], rows: objRows(r, ['name', 'tipo', 'creado', 'roles']).map((x) => x.map(ser)) };
    }
    case 'oracle': {
      const r = await d.q("select username as name, account_status as status, to_char(created, 'YYYY-MM-DD') as created from dba_users order by 1")
        .catch(() => d.q("select username as name, '' as status, to_char(created, 'YYYY-MM-DD') as created from all_users order by 1"));
      return { columns: ['nombre', 'estado', 'creado'], rows: objRows(r, ['name', 'status', 'created']).map((x) => x.map(ser)) };
    }
    case 'clickhouse': {
      const r = await d.q('select name, auth_type, arrayStringConcat(default_roles_list, \', \') as roles from system.users order by name');
      return { columns: ['nombre', 'autenticación', 'roles'], rows: objRows(r, ['name', 'auth_type', 'roles']).map((x) => x.map(ser)) };
    }
    case 'mongo': {
      const r = await d.client.db(d.dbName).command({ usersInfo: 1 });
      return { columns: ['nombre', 'base', 'roles'], rows: (r.users || []).map((u) => [u.user, u.db, (u.roles || []).map((x) => `${x.role}@${x.db}`).join(', ')]) };
    }
    case 'redis': {
      const r = await d.cmd(['ACL', 'LIST']);
      return { columns: ['regla ACL'], rows: (r || []).map((x) => [x]) };
    }
    default: throw new Error('SQLite no tiene usuarios.');
  }
}

async function grants(d, user, host) {
  switch (d.dialect) {
    case 'postgres': {
      const r = await d.q(`select table_schema as esquema, table_name as tabla, string_agg(privilege_type, ', ' order by privilege_type) as permisos
        from information_schema.role_table_grants where grantee = $1 group by 1, 2 order by 1, 2`, [user]);
      return { columns: ['esquema', 'tabla', 'permisos'], rows: objRows(r, ['esquema', 'tabla', 'permisos']) };
    }
    case 'mysql': {
      const [rows] = await d.conn.query(`SHOW GRANTS FOR ?@?`, [user, host || '%']);
      return { columns: ['permiso'], rows: rows.map((x) => [Object.values(x)[0]]) };
    }
    case 'mssql': {
      const r = await d.q(`select perm.state_desc + ' ' + perm.permission_name as permiso, isnull(schema_name(o.schema_id) + '.' + o.name, perm.class_desc) as objeto
        from sys.database_permissions perm join sys.database_principals p on p.principal_id = perm.grantee_principal_id
        left join sys.objects o on o.object_id = perm.major_id where p.name = @p1 order by 2, 1`, [user]);
      return { columns: ['permiso', 'objeto'], rows: objRows(r, ['permiso', 'objeto']) };
    }
    case 'oracle': {
      const r = await d.q(`select owner || '.' || table_name as objeto, privilege as permiso from dba_tab_privs where grantee = :1
        union all select '(sistema)', privilege from dba_sys_privs where grantee = :1
        union all select '(rol)', granted_role from dba_role_privs where grantee = :1 order by 1, 2`, [user])
        .catch(() => d.q('select owner || \'.\' || table_name as objeto, privilege as permiso from user_tab_privs where grantee = :1 order by 1', [user]));
      return { columns: ['objeto', 'permiso'], rows: objRows(r, ['objeto', 'permiso']) };
    }
    case 'clickhouse': {
      const r = await d.q('select access_type as permiso, database as base, table as tabla from system.grants where user_name = {p1:String}', [user]);
      return { columns: ['permiso', 'base', 'tabla'], rows: objRows(r, ['permiso', 'base', 'tabla']) };
    }
    default: return { columns: [], rows: [] };
  }
}

module.exports = { sessions, killSession, sizes, users, grants };
