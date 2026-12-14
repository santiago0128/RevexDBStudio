'use strict';
/*
 * Hilo de trabajo para SQLite: las consultas se ejecutan fuera del hilo principal,
 * así una consulta larga no congela la aplicación y se puede cancelar terminando el hilo.
 * Este código se carga como texto (eval) para que funcione también dentro del paquete asar.
 */
module.exports = `
const { parentPort, workerData } = require('worker_threads');
const Database = require(workerData.modulePath);
let db;
try {
  db = new Database(workerData.file, workerData.opts);
  parentPort.postMessage({ id: 0, result: 'ready' });
} catch (e) {
  parentPort.postMessage({ id: 0, error: { message: e.message, code: e.code } });
}
parentPort.on('message', ({ id, op, sql, params }) => {
  try {
    let result;
    switch (op) {
      case 'all': result = db.prepare(sql).all(...(params || [])); break;
      case 'run': {
        const st = db.prepare(sql);
        if (st.reader) result = { reader: true, columns: st.columns().map((c) => c.name), rows: st.raw(true).all() };
        else result = { reader: false, changes: st.run().changes };
        break;
      }
      case 'change': result = db.prepare(sql).run(...(params || [])).changes; break;
      case 'exec': db.exec(sql); result = true; break;
      case 'inTx': result = db.inTransaction; break;
      case 'close': db.close(); result = true; break;
      default: throw new Error('Operación desconocida: ' + op);
    }
    parentPort.postMessage({ id, result });
  } catch (e) {
    parentPort.postMessage({ id, error: { message: e.message, code: e.code } });
  }
});
`;
