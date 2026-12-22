import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createInfrastructure } from './infra/factory.js';

async function main() {
  const config = loadConfig();
  const infra = await createInfrastructure(config);
  const ctx = await buildApp(config, infra);

  ctx.worker.start();

  const shutdown = async (signal: string) => {
    ctx.app.log.info({ signal }, 'Shutting down Tomato Live...');
    await ctx.worker.stop();
    await ctx.app.close();
    await infra.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await ctx.app.listen({ port: config.port, host: config.host });
  ctx.app.log.info(
    {
      port: config.port,
      host: config.host,
      storageMode: infra.mode,
      evalHooks: config.enableEvalHooks,
      demo: `http://localhost:${config.port}/demo`,
      docs: `http://localhost:${config.port}/docs`,
    },
    'Tomato Live backend started'
  );
}

main().catch((err) => {
  console.error('Failed to start Tomato Live:', err);
  process.exit(1);
});
