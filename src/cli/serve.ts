import { Command, Option } from 'commander';
import { loadConfig } from '../config/load.js';
import type { Config } from '../config/schema.js';
import { runServer } from '../server/runtime.js';

export { runServer, type RunServerOptions } from '../server/runtime.js';

export function registerServeCommand(program: Command): void {
  program.command('serve')
    .description('Run authenticated transport with protocol-specific tool-use enforcement.')
    .option('--config <path>', 'configuration file path')
    .addOption(new Option('--log-level <level>', 'override configured log level')
      .choices(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']))
    .action(async (options: { config?: string; logLevel?: Config['log_level'] }) => {
      const config = await loadConfig(options.config);
      if (options.logLevel) config.log_level = options.logLevel;
      await runServer(config);
    });
}
