import { httpServer } from './app.js';
import { env } from './config/env.js';
import { startGeniusPayPollingJob } from './jobs/geniuspay-polling.job.js';

httpServer.listen(env.port, () => {
  console.log(`Serveur BOLOU-HK + Socket.io démarré sur http://localhost:${env.port}`);
  startGeniusPayPollingJob();
});