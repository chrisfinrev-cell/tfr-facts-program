/**
 * PM2 production process file (Linux host).
 *
 * Usage:
 *   pm2 start ecosystem.config.js
 *   pm2 save && pm2 startup
 *
 * Windows / local (optional):
 *   $env:DOTENV_CONFIG_PATH='.env.production'
 *   node -r dotenv/config node_modules/pm2/bin/pm2 start ecosystem.config.js
 *
 * Apps:
 *   facts-money-api          — Express API (server.js)
 *   facts-money-master-cron  — 1st/7th UTC schedule watcher
 *   facts-money-backup       — daily 03:00 UTC PG + JSON backup
 */
module.exports = {
  apps: [
    {
      name: 'facts-money-api',
      script: 'npm',
      args: 'run start',
      cwd: '/opt/facts-money/app',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      kill_timeout: 5000,
      env: {
        NODE_ENV: 'production',
        TZ: 'UTC',
        PGSSLMODE: 'require'
      },
      error_file: '/var/log/pm2/facts-money-api-error.log',
      out_file: '/var/log/pm2/facts-money-api-out.log',
      merge_logs: true,
      time: true
    },
    {
      name: 'facts-money-master-cron',
      script: 'node',
      args: 'jobs/master-cron-runner.js --mode=schedule',
      cwd: '/opt/facts-money/app',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '256M',
      kill_timeout: 10000,
      env: {
        NODE_ENV: 'production',
        TZ: 'UTC',
        PGSSLMODE: 'require',
        MASTER_CRON_MODE: 'schedule'
      },
      error_file: '/var/log/pm2/facts-money-master-cron-error.log',
      out_file: '/var/log/pm2/facts-money-master-cron-out.log',
      merge_logs: true,
      time: true
    },
    {
      name: 'facts-money-backup',
      script: './scripts/run-pg-and-json-backup.sh',
      cwd: '/opt/facts-money/app',
      instances: 1,
      exec_mode: 'fork',
      autorestart: false,
      cron_restart: '0 3 * * *',
      watch: false,
      max_memory_restart: '512M',
      kill_timeout: 15000,
      env: {
        NODE_ENV: 'production',
        TZ: 'UTC',
        PGSSLMODE: 'require',
        BACKUP_DIR: '/var/backups/facts-money'
      },
      error_file: '/var/log/pm2/facts-money-backup-error.log',
      out_file: '/var/log/pm2/facts-money-backup-out.log',
      merge_logs: true,
      time: true
    }
  ]
};
