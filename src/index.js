'use strict';

const config = require('./config');
const logger = require('./logger');
const Connection = require('./connection');
const { startHeartbeat } = require('./heartbeat');
const { createTaskRunner } = require('./taskRunner');
const { startInternalApiServer } = require('./internalApi');
const { createDesktopControl } = require('./desktopControl');
const { createLawApp } = require('./localLaw/app');
const { ensureGraph } = require('./localLaw/runtime');
const { checkLocalStartup } = require('./localLaw/startup');
const { createLawLibraryRelay } = require('./localLaw/relay');
const { redirectPort, startLawAiRedirect } = require('../scripts/start-law-ai-ui');

async function main() {
  const startup = await checkLocalStartup(config.internalApiPort);
  if (startup.alreadyRunning) {
    console.log('\nAppofasistis is already running. No second copy was started.');
    // /health identifies the HTTP server even when its database has stopped.
    const graph = await ensureGraph();
    // A recovered database must outlive this second launcher.
    graph.owned?.unref();
    console.log(graph.owned ? 'Local Neo4j restarted. Refresh any open pages.' : 'Local Neo4j is connected.');
    console.log('Open ' + startup.url);
    console.log(`Local AI: http://127.0.0.1:${config.internalApiPort}/laws/ai/\n`);
    return;
  }
  config.validate();
  const graph = await ensureGraph();
  let connection;
  let stopHeartbeat = () => {};
  let stopInternalApi;
  let lawAiRedirect;
  let stopping = false;
  let desktop;
  const taskRunner = createTaskRunner({ send: message => connection && connection.send(message) });
  const lawApp = createLawApp({ storeOptions: { ...graph.settings, dataDirectory: config.legalDataDirectory },
    getWorkerStatus: () => ({ enabled: config.workerEnabled, connected: Boolean(connection?.connected) }) });

  async function shutdown(signal, code = 0) {
    if (stopping) return;
    stopping = true;
    desktop?.close();
    logger.info('Stopping Appofasistis:', signal);
    stopHeartbeat();
    lawAiRedirect?.close();
    if (stopInternalApi) stopInternalApi();
    if (connection) connection.close();
    await lawApp.close();
    await graph.stop();
    process.exit(code);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  try {
    await lawApp.store.ready;
    if (process.platform === 'win32') {
      desktop = createDesktopControl({
        directory: require('node:path').join(__dirname, '..', '.runtime'),
        shutdown: () => shutdown('Desktop stop'),
        getActivity() {
          const tasks = taskRunner.getActiveTasks();
          const activity = lawApp.activity();
          return { ...activity, tasks, capacity: config.maxConcurrentTasks, busy: Boolean(tasks || activity.busy),
            worker: !config.workerEnabled ? 'Disabled' : connection?.connected ? 'Connected' : 'Connecting' };
        },
      });
    }
    stopInternalApi = startInternalApiServer({ port: config.internalApiPort, workerToken: config.workerToken, logger, lawApp, desktop });
    stopInternalApi.server.once('error', () => shutdown('Local server failed', 1));
    await new Promise((resolve, reject) => { stopInternalApi.server.once('listening', resolve); stopInternalApi.server.once('error', reject); });
    const lawAiUrl = `http://127.0.0.1:${config.internalApiPort}/laws/ai/`;
    if (config.internalApiPort !== redirectPort) {
      lawAiRedirect = startLawAiRedirect(config.internalApiPort);
      lawAiRedirect.once('error', error => {
        logger.warn(`Local AI shortcut on port ${redirectPort} could not start (${error.code}). Open ${lawAiUrl} directly.`);
      });
    }
    if (config.workerEnabled) {
      const lawLibrary = config.lawLibraryShare ? createLawLibraryRelay({ port: config.internalApiPort, logger }) : null;
      connection = new Connection(message => taskRunner.handleMessage(message), lawLibrary);
      connection.connect();
      stopHeartbeat = startHeartbeat(connection, () => taskRunner.getActiveTasks());
    }
    logger.info('Greek laws: http://localhost:' + config.internalApiPort + '/');
    logger.info('Local AI: ' + lawAiUrl);
    logger.info('Graph database: Neo4j on this PC');
    logger.info('Local data directory:', config.legalDataDirectory);
    if (!config.workerEnabled) logger.info('Local mode. Appofa connection is disabled.');
  } catch (error) {
    logger.error(error.message);
    await shutdown('Startup failed', 1);
  }
}

main().catch(error => { logger.error(error.message); process.exitCode = 1; });
