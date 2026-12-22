import { parentPort, workerData } from 'node:worker_threads';
import { openStore } from './store.js';
import { startDispatcher } from './dispatch.js';

// This thread owns its connection and only consumes committed queue entries.
const db = openStore(workerData);
const stop = startDispatcher(db);

// Finish the current synchronous transaction before closing SQLite.
parentPort.once('message', () => {
  stop();
  db.close();
});
